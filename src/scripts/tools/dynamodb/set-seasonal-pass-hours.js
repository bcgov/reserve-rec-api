/**
 * Seasonal AM/PM pass hours  (Ref bcgov/reserve-rec-public#837)
 *
 * AM passes end, and PM passes start, at 1pm in summer and 12pm in winter. The
 * summer policies (policy::reservation::2 AM, ::3 PM) are shared by every park,
 * so a winter park gets its own copies with the winter hours and is pointed at
 * them for the season, then pointed back.
 *
 * For the chosen SEASON this script:
 *   1. writes each policy in `policies`: a copy of its `from` policy with the
 *      listed temporal anchors and window closes set to the given hour;
 *   2. points each product in `products` at its policy;
 *   3. regenerates the baked reservationContext on those products' productDate
 *      rows from FROM_DATE onward. Rows snapshot the resolved times at creation,
 *      so steps 1 and 2 alone change nothing a visitor sees.
 * Existing bookings keep the times they were booked with.
 *
 * Run it with current tzdata (Node 22, tz 2026e or later): America/Vancouver is
 * UTC-7 all year, and an older ICU bakes winter times an hour late.
 *
 * Usage (DRY RUN — prints intended writes, writes nothing):
 *   SEASON=winter TABLE_NAME=ReserveRecApi-Test-ReferenceDataStack-ReferenceDataTable \
 *   AWS_REGION=ca-central-1 DRY_RUN=1 node set-seasonal-pass-hours.js
 *
 * Apply: drop DRY_RUN.  FROM_DATE=YYYY-MM-DD overrides the default of today (UTC).
 * Local: add DYNAMODB_ENDPOINT_URL=http://localhost:8000
 */

'use strict';

const crypto = require('crypto');
const AWS = require('aws-sdk');
const { regenerateProductDates } = require('./lib/reservation-context');

const SEYMOUR_AM = { pk: 'product::bcparks_15::dayuse::2', sk: '1' };
const SEYMOUR_PM = { pk: 'product::bcparks_15::dayuse::2', sk: '2' };

// hours: anchor id → hour, or '<window id>.close' → hour.
const SEASONS = {
  winter: {
    policies: {
      'policy::reservation::am-winter': {
        from: 'policy::reservation::2',
        displayName: 'Standard day-use AM reservation policy (Winter)',
        hours: { checkOutTime: 12, noShowTime: 12, 'reservationWindow.close': 12 },
      },
      'policy::reservation::pm-winter': {
        from: 'policy::reservation::3',
        displayName: 'Standard day-use PM reservation policy (Winter)',
        hours: { checkInTime: 12 },
      },
    },
    products: [
      { ...SEYMOUR_AM, policy: 'policy::reservation::am-winter' },
      { ...SEYMOUR_PM, policy: 'policy::reservation::pm-winter' },
    ],
  },
  summer: {
    policies: {},
    products: [
      { ...SEYMOUR_AM, policy: 'policy::reservation::2' },
      { ...SEYMOUR_PM, policy: 'policy::reservation::3' },
    ],
  },
};

const DRY_RUN = !!process.env.DRY_RUN;
const TABLE_NAME = process.env.TABLE_NAME || 'ReserveRecApi-Local-ReferenceDataStack-ReferenceDataTable';
const FROM_DATE = process.env.FROM_DATE || new Date().toISOString().slice(0, 10);
const SEASON = SEASONS[process.env.SEASON];

const ddb = new AWS.DynamoDB.DocumentClient({
  region: process.env.AWS_REGION || 'ca-central-1',
  ...(process.env.DYNAMODB_ENDPOINT_URL ? { endpoint: process.env.DYNAMODB_ENDPOINT_URL } : {}),
});

const log = (...a) => console.log(...a);

async function getItem(pk, sk) {
  const res = await ddb.get({ TableName: TABLE_NAME, Key: { pk, sk } }).promise();
  return res.Item || null;
}

function buildPolicy(source, pk, spec, existing) {
  const policy = JSON.parse(JSON.stringify(source));
  const now = new Date().toISOString();
  const rules = policy.productDateRules || {};
  for (const [key, hour] of Object.entries(spec.hours)) {
    const [id, end] = key.split('.');
    const target = end
      ? (rules.temporalWindows || []).find((w) => w.id === id)?.[end]
      : (rules.temporalAnchors || []).find((a) => a.id === id);
    if (!target?.timeOfDay) throw new Error(`${spec.from} has no ${key}.timeOfDay to set`);
    target.timeOfDay = { ...target.timeOfDay, hour };
  }
  return {
    ...policy,
    pk,
    sk: 'v1',
    policyId: pk.split('::').pop(),
    globalId: existing?.globalId || crypto.randomUUID(),
    displayName: spec.displayName,
    createdAt: existing?.createdAt || now,
    lastUpdated: now,
  };
}

function describeHours(policy) {
  const a = Object.fromEntries((policy.productDateRules?.temporalAnchors || []).map((x) => [x.id, x.timeOfDay?.hour]));
  const rw = (policy.productDateRules?.temporalWindows || []).find((w) => w.id === 'reservationWindow');
  return `checkIn ${a.checkInTime}, checkOut ${a.checkOutTime}, noShow ${a.noShowTime}, discoveryClose ${a.discoveryWindowClose}, reservationWindow.close ${rw?.close?.timeOfDay?.hour}`;
}

async function main() {
  if (!SEASON) throw new Error(`SEASON must be one of: ${Object.keys(SEASONS).join(', ')}`);
  log(`Seasonal pass hours: ${process.env.SEASON} — table=${TABLE_NAME} from=${FROM_DATE} ${DRY_RUN ? '(DRY RUN)' : '(APPLY)'}`);

  // Resolve every policy and product before writing anything.
  const policies = new Map();
  for (const [pk, spec] of Object.entries(SEASON.policies)) {
    const source = await getItem(spec.from, 'v1');
    if (!source) throw new Error(`Source policy ${spec.from} not found`);
    policies.set(pk, buildPolicy(source, pk, spec, await getItem(pk, 'v1')));
  }
  const products = [];
  for (const target of SEASON.products) {
    const product = await getItem(target.pk, target.sk);
    if (!product) throw new Error(`Product ${target.pk} ${target.sk} not found`);
    const policy = policies.get(target.policy) || await getItem(target.policy, 'v1');
    if (!policy) throw new Error(`Policy ${target.policy} not found`);
    products.push({ product, policy });
  }

  log(`\nPolicies (${policies.size}):`);
  for (const [pk, policy] of policies) {
    log(`  ${pk}  "${policy.displayName}"  ${describeHours(policy)}`);
    if (!DRY_RUN) await ddb.put({ TableName: TABLE_NAME, Item: policy }).promise();
  }

  log(`\nProducts (${products.length}):`);
  let total = 0;
  for (const { product, policy } of products) {
    const current = product.reservationPolicy?.primaryKey?.pk;
    log(`  ${product.displayName}  [${product.pk} sk=${product.sk}]  ${current} → ${policy.pk}`);
    log(`    ${describeHours(policy)}`);
    if (!DRY_RUN) {
      await ddb.update({
        TableName: TABLE_NAME,
        Key: { pk: product.pk, sk: product.sk },
        UpdateExpression: 'SET reservationPolicy.primaryKey = :key, lastUpdated = :now',
        ExpressionAttributeValues: { ':key': { pk: policy.pk, sk: 'v1' }, ':now': new Date().toISOString() },
      }).promise();
    }
    const count = await regenerateProductDates(ddb, TABLE_NAME, product, policy, { dryRun: DRY_RUN, fromDate: FROM_DATE });
    total += count;
    log(`    ${DRY_RUN ? 'would regenerate' : 'regenerated'} ${count} productDate row(s) >= ${FROM_DATE}`);
  }

  log(`\n${DRY_RUN ? `DRY RUN complete — ${total} productDate row(s) would be rewritten, no writes performed.` : `Done — ${total} productDate row(s) rewritten.`}`);
}

main().catch((e) => { console.error('Failed:', e.message || e); process.exit(1); });
