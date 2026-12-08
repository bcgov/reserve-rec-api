#!/usr/bin/env node

const readline = require('readline');
const path = require('path');
const { pathToFileURL } = require('url');
const {
  AdminUpdateUserAttributesCommand,
  CognitoIdentityProviderClient,
  ListUserPoolsCommand,
  ListUsersCommand,
} = require('@aws-sdk/client-cognito-identity-provider');

const fetch = globalThis.fetch || require('node-fetch');

// I open all three repos in one window for convenience in VS code, so paths are relative for this script
const isoEntryPath = path.resolve(
  __dirname,
  '../../../../reserve-rec-public/node_modules/iso-3166/index.js'
);

const REGION = process.env.AWS_REGION || 'ca-central-1';
const DRY_RUN = process.argv.includes('--dry-run');
const NOMINATIM_DELAY_MS = 1100;
const AUTO_COUNTRIES = new Set(['CA', 'US']);

const COUNTRY_OVERRIDES = {
  'u.s.a.': 'United States of America',
  usa: 'United States of America',
  'united states': 'United States of America',
  can: 'Canada',
};

const PROVINCE_OVERRIDES = {
  'b c': 'British Columbia',
  bc: 'British Columbia',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Prompt user for input
 */
function createPrompt() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return {
    ask: (question) => new Promise((resolve) => rl.question(question, resolve)),
    close: () => rl.close(),
  };
}

/**
 * List all user pools
 */
async function listUserPools(client) {
  const pools = [];
  let NextToken;

  do {
    const response = await client.send(new ListUserPoolsCommand({ MaxResults: 60, NextToken }));
    pools.push(...(response.UserPools || []));
    NextToken = response.NextToken;
  } while (NextToken);

  return pools;
}

/**
 * Select a user pool
 */
async function selectUserPool(client, prompt) {
  const pools = await listUserPools(client);
  if (pools.length === 0) {
    throw new Error(`No Cognito user pools found in ${REGION}.`);
  }

  if (process.env.USER_POOL_ID) {
    const matched = pools.find((pool) => pool.Id === process.env.USER_POOL_ID);
    if (!matched) {
      throw new Error(`USER_POOL_ID ${process.env.USER_POOL_ID} not found in ${REGION}.`);
    }
    return matched;
  }

  console.log('\nAvailable Cognito user pools:');
  pools.forEach((pool, index) => console.log(`${index + 1}. ${pool?.Name} (${pool?.Id})`));

  while (true) {
    const answer = (await prompt.ask('Select a user pool by number: ')).trim();
    const selectedIndex = Number(answer) - 1;
    if (Number.isInteger(selectedIndex) && selectedIndex >= 0 && selectedIndex < pools.length) {
      return pools[selectedIndex];
    }
    console.log('Enter one of the listed numbers.');
  }
}

function getAttribute(user, name) {
  return user.Attributes?.find((attribute) => attribute.Name === name)?.Value || '';
}

/**
 * Get all users from a pool and return them with pagination handled.
 */
async function getAllUsers(client, userPoolId) {
  const allUsers = [];
  let PaginationToken;

  try {
    do {
      const command = new ListUsersCommand({
        UserPoolId: userPoolId,
        PaginationToken,
      });

      const response = await client.send(command);
      if (response.Users) {
        allUsers.push(...response.Users);
      }

      PaginationToken = response.PaginationToken;
    } while (PaginationToken);

    return allUsers;
  } catch (error) {
    console.error('Error fetching users:', error);
    throw error;
  }
}

/**
 * Build lookup maps for countries and subdivisions.
 */
function buildLookups(countries, subdivisions) {
  const countryNameToAlpha2 = new Map();
  const validAlpha2 = new Set();

  // Build country name to code map
  for (const entry of countries || []) {
    const code = (entry.alpha2 || entry.code || '').toUpperCase();
    if (!code) continue;
    validAlpha2.add(code);

    // Map names to code
    for (const candidate of [entry.name, entry.officialName, entry.shortName]) {
      if (typeof candidate === 'string' && candidate.trim()) {
        countryNameToAlpha2.set(candidate.trim().toLowerCase(), code);
      }
    }
  }

  const subdivisionLookup = new Map();
  const validSubdivisionCodes = new Set();

  for (const sub of subdivisions || []) {
    const subCode = (sub.code || '').toUpperCase(); // e.g. "CA-BC" or "DE-BY"
    if (!subCode) continue;
    validSubdivisionCodes.add(subCode);

    const countryCode = subCode.includes('-')
      ? subCode.split('-')[0]
      : (sub.country || '').toUpperCase();
    const shortPart = subCode.includes('-') ? subCode.split('-')[1] : subCode;

    if (countryCode && shortPart) {
      subdivisionLookup.set(`${countryCode}:${shortPart.toLowerCase()}`, subCode);
    }
    if (countryCode && typeof sub.name === 'string' && sub.name.trim()) {
      subdivisionLookup.set(`${countryCode}:${sub.name.trim().toLowerCase()}`, subCode);
    }
  }

  return { countryNameToAlpha2, validAlpha2, subdivisionLookup, validSubdivisionCodes };
}


/**
 * Resolve country code
 */
function resolveCountryIso2(rawValue, lookups, iso31661Alpha3ToAlpha2) {
  if (!rawValue || !rawValue.trim()) return '';
  const cleaned = rawValue.trim().toLowerCase();
  const overridden = (COUNTRY_OVERRIDES[cleaned] || cleaned).toLowerCase();

  const upper = overridden.toUpperCase();
  if (lookups.validAlpha2.has(upper)) {
    return upper;
  }

  if (/^[A-Z]{3}$/.test(upper) && iso31661Alpha3ToAlpha2?.[upper]) {
    return iso31661Alpha3ToAlpha2[upper];
  }

  return lookups.countryNameToAlpha2.get(overridden) || '';
}

/**
 * Get province code for a country by its alpha2 code
 */
function resolveProvinceIso2(rawValue, countryAlpha2, lookups) {
  if (!rawValue || !rawValue.trim()) return '';
  const cleaned = rawValue.trim().toLowerCase();
  if (cleaned === 'other') return '';

  const overridden = (PROVINCE_OVERRIDES[cleaned] || cleaned).toLowerCase();

  const upper = overridden.toUpperCase();
  if (lookups.validSubdivisionCodes.has(upper)) {
    return upper;
  }

  if (countryAlpha2) {
    const byKey = lookups.subdivisionLookup.get(`${countryAlpha2}:${overridden}`);
    if (byKey) return byKey;

    const prefixed = `${countryAlpha2}-${upper}`;
    if (lookups.validSubdivisionCodes.has(prefixed)) {
      return prefixed;
    }
  }

  return '';
}

/**
 * Build address query
 */
function buildUserAddressQuery(user, countryCode) {
  const streetAddress = getAttribute(user, 'custom:streetAddress');
  const city = getAttribute(user, 'custom:city');
  const postalCode = getAttribute(user, 'custom:postalCode');

  let fallbackStreet = '';
  if (!streetAddress) {
    const rawAddress = getAttribute(user, 'address');
    if (rawAddress) {
      try {
        const parsed = JSON.parse(rawAddress);
        fallbackStreet = parsed.street_address || parsed.formatted || '';
      } catch {
        fallbackStreet = rawAddress;
      }
    }
  }

  const primaryStreet = streetAddress || fallbackStreet;
  return [primaryStreet, city, postalCode, countryCode].filter(Boolean).join(', ');
}

/**
 * Query nominatim for address
 */
async function queryNominatim(candidate, countryCode) {
  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.searchParams.set('q', candidate);
  url.searchParams.set('format', 'json');
  url.searchParams.set('addressdetails', '1');
  url.searchParams.set('limit', '1');
  if (countryCode && /^[A-Z]{2}$/.test(countryCode)) {
    url.searchParams.set('countrycodes', countryCode.toLowerCase());
  }

  const response = await fetch(url.toString(), {
    method: 'GET',
    headers: {
      'User-Agent': 'your-project-cognito-cleanup/1.0 (you@yourcompany.com)',
      Accept: 'application/json',
      'Accept-Language': 'en,de',
    },
  });

  if (!response.ok) {
    return { ok: false, status: response.status, address: null };
  }

  const results = await response.json();
  return { ok: true, status: response.status, address: results?.[0]?.address || null };
}

/**
 * Use nominatim to suggest region from address query
 */
async function suggestRegionFromAddress(query, countryCode, postalCode, lookups) {
  const candidates = [query];
  if (postalCode && countryCode) {
    const postalQuery = `${postalCode}, ${countryCode}`;
    if (!candidates.includes(postalQuery)) {
      candidates.push(postalQuery);
    }
  }

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (!candidate) continue;

    if (i > 0) {
      await sleep(NOMINATIM_DELAY_MS);
    }

    const res = await queryNominatim(candidate, countryCode);
    if (!res.ok) {
      console.warn(`  [Geocoder HTTP ${res.status}] for query "${candidate}"`);
      continue;
    }

    const addr = res.address;
    if (!addr) continue;

    const directIso = (addr['ISO3166-2-lvl4'] || addr['ISO3166-2-lvl3'] || '').toUpperCase();
    if (directIso && lookups?.validSubdivisionCodes?.has(directIso)) {
      return {
        suggestion: directIso,
        rawRegion: addr.state || addr.region || addr.province || directIso,
        matchedQuery: candidate,
      };
    }

    const rawRegion = addr.state || addr.region || addr.province || addr.county || '';
    if (rawRegion) {
      const mapped = lookups ? resolveProvinceIso2(rawRegion, countryCode, lookups) : '';
      return {
        suggestion: mapped || rawRegion,
        rawRegion,
        matchedQuery: candidate,
      };
    }
  }

  return { suggestion: '', rawRegion: '', matchedQuery: query };
}

/**
 * Prompt user for country input
 */
async function promptForCountry(prompt, currentCountry, lookups, iso31661Alpha3ToAlpha2) {
  while (true) {
    const input = (
      await prompt.ask(
        `Unmatched custom:country "${currentCountry}". Enter ISO code or name (Enter or "-" to skip): `
      )
    ).trim();

    if (!input || input === '-') return '';

    const resolved = resolveCountryIso2(input, lookups, iso31661Alpha3ToAlpha2);
    if (resolved) {
      console.log(`  Resolved "${input}" -> "${resolved}"`);
      return resolved;
    }

    const confirm = (
      await prompt.ask(`  No ISO match for "${input}". Save "${input}" literally? [y/N]: `)
    )
      .trim()
      .toLowerCase();

    if (confirm === 'y' || confirm === 'yes') {
      return input;
    }
  }
}

/**
 * Offer province suggestion to user and get input
 */
async function promptForProvince(prompt, currentProvince, suggestedValue, effectiveCountry, lookups) {
  while (true) {
    const promptMessage = suggestedValue
      ? `custom:province is "${currentProvince}". Suggested: "${suggestedValue}". Press Enter to accept, enter code/name, or "-" to skip: `
      : `custom:province is "${currentProvince}". Enter ISO code or name (Enter or "-" to skip): `;

    const input = (await prompt.ask(promptMessage)).trim();

    if (input === '-') {
      return '';
    }

    if (!input) {
      if (!suggestedValue) return '';
      return resolveProvinceIso2(suggestedValue, effectiveCountry, lookups) || suggestedValue;
    }

    const resolved = resolveProvinceIso2(input, effectiveCountry, lookups);
    if (resolved) {
      console.log(`  Resolved "${input}" -> "${resolved}"`);
      return resolved;
    }

    const confirm = (
      await prompt.ask(`  No ISO match for "${input}". Save "${input}" literally? [y/N]: `)
    )
      .trim()
      .toLowerCase();

    if (confirm === 'y' || confirm === 'yes') {
      return input;
    }
  }
}

async function main() {
  const {
    iso31661,
    iso31662,
    iso31661Alpha3ToAlpha2,
  } = await import(pathToFileURL(isoEntryPath).href);

  const client = new CognitoIdentityProviderClient({ region: REGION });
  const prompt = createPrompt();

  try {
    console.log(`Cognito ISO attribute updater (${REGION})${DRY_RUN ? ' [DRY RUN]' : ''}`);

    const pool = await selectUserPool(client, prompt);
    console.log(`\nSelected pool: ${pool.Name} (${pool.Id})`);

    const lookups = buildLookups(iso31661, iso31662);
    const users = await getAllUsers(client, pool.Id);
    console.log(`Found ${users.length} users.\n`);

    let updated = 0;
    let unchanged = 0;

    // Loop through users to check and update country/province
    for (const user of users) {
      const email = getAttribute(user, 'email');
      const currentCountry = getAttribute(user, 'custom:country');
      const currentProvince = getAttribute(user, 'custom:province');

      // Resolve country code first
      let finalCountry = resolveCountryIso2(currentCountry, lookups, iso31661Alpha3ToAlpha2);
      
      // Track if header printed for this user to avoid duplicate logs
      let printedUserHeader = false;
      const printHeaderOnce = () => {
        if (!printedUserHeader) {
          console.log(`\nUser: ${user.Username}${email ? ` (${email})` : ''}`);
          printedUserHeader = true;
        }
      };

      // Determine if country is auto (in AUTO_COUNTRIES, Canada or US)
      const preliminaryCountry = (finalCountry || currentCountry).trim().toUpperCase();
      const isAutoCountry = AUTO_COUNTRIES.has(preliminaryCountry);

      // Prompt for country if needed
      if (currentCountry && !finalCountry && !isAutoCountry) {
        printHeaderOnce();
        finalCountry = await promptForCountry(
          prompt,
          currentCountry,
          lookups,
          iso31661Alpha3ToAlpha2
        );
      }

      // Determine effective country for province logic
      const effectiveCountry = (finalCountry || currentCountry).trim().toUpperCase();
      const shouldAutoApplyProvince = AUTO_COUNTRIES.has(effectiveCountry);
      const isDefaultOther = currentProvince.trim().toLowerCase() === 'other';

      // Resolve province code next
      let finalProvince = resolveProvinceIso2(currentProvince, effectiveCountry, lookups);

      // Prompt for province if needed
      if (!shouldAutoApplyProvince && currentProvince && (!finalProvince || isDefaultOther)) {
        printHeaderOnce();
        const postalCode = getAttribute(user, 'custom:postalCode');
        const addressQuery = buildUserAddressQuery(user, effectiveCountry);
        let suggestedValue = '';

        // Try to suggest province from the user's address
        if (addressQuery) {
          console.log(`  Address lookup query: "${addressQuery}"`);
          const { suggestion, rawRegion, matchedQuery } = await suggestRegionFromAddress(
            addressQuery,
            effectiveCountry,
            postalCode,
            lookups
          );

          // Offer the suggestion to the user
          if (suggestion) {
            suggestedValue = suggestion;
            console.log(
              `  Suggested "${suggestion}"${rawRegion && rawRegion !== suggestion ? ` (from "${rawRegion}")` : ''} via "${matchedQuery}"`
            );
          } else {
            console.log(`  No region suggestion found for "${addressQuery}"`);
          }

          await sleep(NOMINATIM_DELAY_MS);
        }

        // Prompt for province with suggestion
        finalProvince = await promptForProvince(
          prompt,
          currentProvince,
          suggestedValue,
          effectiveCountry,
          lookups
        );
      }

      const attributes = [];

      // Update country if changed
      if (finalCountry && finalCountry !== currentCountry) {
        attributes.push({ Name: 'custom:country', Value: finalCountry });
      }

      // Update province if changed
      if (finalProvince && finalProvince !== currentProvince) {
        attributes.push({ Name: 'custom:province', Value: finalProvince });
      }

      // Skip if no changes
      if (attributes.length === 0) {
        unchanged += 1;
        continue;
      }

      // Summarize changes for logging
      const changeSummary = attributes
        .map((attr) => `${attr.Name}: "${getAttribute(user, attr.Name)}" -> "${attr.Value}"`)
        .join(', ');

      if (DRY_RUN) {
        console.log(`[DRY RUN] ${user.Username}: ${changeSummary}`);
        updated += 1;
        continue;
      }

      // Apply changes
      await client.send(
        new AdminUpdateUserAttributesCommand({
          UserPoolId: pool.Id,
          Username: user.Username,
          UserAttributes: attributes,
        })
      );

      updated += 1;
      console.log(`[UPDATED] ${user.Username}: ${changeSummary}`);
    }

    console.log(
      `\nDone. ${DRY_RUN ? 'Would update' : 'Updated'}: ${updated}, Unchanged: ${unchanged}`
    );
  } finally {
    prompt.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Unable to update Cognito users: ${error.message}`);
    process.exitCode = 1;
  });
}
