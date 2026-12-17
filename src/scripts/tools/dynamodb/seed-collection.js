/**
 * DynamoDB Collection Seeding Script
 *
 * Seeds a full collection hierarchy directly to DynamoDB using AWS SDK v2 DocumentClient.
 * Writes: geozone, facilities, activities, products, productDates, inventoryPools,
 *         counters, and relationships.
 *
 * Usage:
 *   TABLE_NAME=ReserveRecApi-Local-ReferenceDataTable \
 *   DYNAMODB_ENDPOINT_URL=http://localhost:8000 \
 *   node seed-collection.js
 *
 * To target a different environment, set TABLE_NAME and DYNAMODB_ENDPOINT_URL accordingly.
 * To seed only some of the collections below, set COLLECTION_IDS=bcparks_15,bcparks_7.
 * To seed a collection that is not here yet, add an entry to SEED_CONFIG.
 */

const AWS = require('aws-sdk');
const { randomUUID } = require('crypto');
const { updateConsoleProgress, finishConsoleUpdates, errorConsoleUpdates } = require('./progressIndicator');
const { 
  SEED_DATA,
  ALL_COLLECTION_IDS,
  DAYUSE_POLICY_CHANGE,
  BACKCOUNTRYCAMP_POLICY_CHANGE,
  DAYUSE_POLICY_FEE,
  BACKCOUNTRYCAMP_POLICY_FEE_1,
  BACKCOUNTRYCAMP_POLICY_FEE_2,
  BACKCOUNTRYCAMP_POLICY_FEE_3,
  DAYUSE_POLICY_PARTY__VEHICLE,
  DAYUSE_POLICY_PARTY__TRAIL,
  BACKCOUNTRYCAMP_POLICY_PARTY,
  DAYUSE_POLICY_RESERVATION_DATE_RULES__ALL_DAY,
  DAYUSE_POLICY_RESERVATION_DATE_RULES__AM,
  DAYUSE_POLICY_RESERVATION_DATE_RULES__PM,
  BACKCOUNTRYCAMP_POLICY_RESERVATION_DATE_RULES 
} = require('./seed_data');


// ─────────────────────────────────────────────────────────────────────────────
// CONFIGURATION — edit this section for each collection
// ─────────────────────────────────────────────────────────────────────────────

const SEED_CONFIG = SEED_DATA;

// ─────────────────────────────────────────────────────────────────────────────
// AWS / DynamoDB setup
// ─────────────────────────────────────────────────────────────────────────────

const TABLE_NAME = process.env.TABLE_NAME || 'ReserveRecApi-Local-ReferenceDataStack-ReferenceDataTable';
const MAX_BATCH_SIZE = 25;

const options = {
  region: process.env.AWS_REGION || 'local',
  endpoint: process.env.DYNAMODB_ENDPOINT_URL || 'http://localhost:8000/'
};

console.log('Using DynamoDB config:', options);
console.log('Table:', TABLE_NAME);

const dynamodb = new AWS.DynamoDB.DocumentClient(options);

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function now() {
  return new Date().toISOString();
}

// Holidays for remaining days of 2026
const HOLIDAYS = [
  '2026-09-30',
  '2026-10-12',
  '2026-11-11',
  '2026-12-25',
];

const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
]

/**
 * Generates selected dates between startDate and endDate (inclusive).
 * weekdays accepts names (for example, ['Friday', 'Saturday']) or UTC day
 * numbers (0 = Sunday through 6 = Saturday).
 */
function buildDateRange(startDate, endDate, weekdays = WEEKDAYS, holidays = HOLIDAYS) {
  const weekdayNumbers = weekdays === null
    ? null
    : new Set((Array.isArray(weekdays) ? weekdays : [weekdays]).map(day => {
      if (typeof day === 'number' && day >= 0 && day <= 6) return day;

      const dayName = String(day).trim().toLowerCase();
      const dayNumber = {
        sunday: 0,
        monday: 1,
        tuesday: 2,
        wednesday: 3,
        thursday: 4,
        friday: 5,
        saturday: 6,
      }[dayName];

      if (dayNumber === undefined) {
        throw new Error(`Invalid weekday: ${day}`);
      }
      return dayNumber;
    }));
  const holidayDates = new Set(holidays);
  const dates = [];
  const current = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  while (current <= end) {
    const date = current.toISOString().slice(0, 10);
    if (weekdayNumbers === null || weekdayNumbers.has(current.getUTCDay()) || holidayDates.has(date)) {
      dates.push(date);
    }
    current.setUTCDate(current.getUTCDate() + 1);
  }
  return dates;
}


// ─────────────────────────────────────────────────────────────────────────────
// Reservation context computation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Converts a local date + hour in the given timezone to a UTC epoch millisecond value.
 * Uses the Intl offset trick: probe a UTC time, see what local clock shows, compute the diff.
 */
function localToEpochMs(dateStr, hour, timezone) {
  const localStr = `${dateStr}T${String(hour).padStart(2, '0')}:00:00`;
  const probe = new Date(localStr + 'Z');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(probe).reduce((acc, { type, value }) => ({ ...acc, [type]: value }), {});
  const shownHour = parts.hour === '24' ? 0 : parseInt(parts.hour, 10);
  const localShown = new Date(`${parts.year}-${parts.month}-${parts.day}T${String(shownHour).padStart(2, '0')}:${parts.minute}:00Z`).getTime();
  const offsetMs = probe.getTime() - localShown;
  return probe.getTime() + offsetMs;
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Computes the reservationContext for a productDate given its reservation policy.
 * All temporal values are epoch milliseconds.
 */
function computeReservationContext(date, timezone, passType = 'ALL_DAY', activitySubType = 'VEHICLE') {
  const passTimes = {
    ALL_DAY: { checkInHour: 7, checkOutHour: 17 },
    AM: { checkInHour: 7, checkOutHour: 13 },
    PM: { checkInHour: 13, checkOutHour: 17 },
    PERMIT: { checkInHour: 13, checkOutHour: 12 }
  };
  const { checkInHour, checkOutHour } = passTimes[passType] || passTimes.ALL_DAY;

  const checkInMs       = localToEpochMs(date, checkInHour, timezone);
  const checkOutMs      = localToEpochMs(date, checkOutHour, timezone);
  const noShowMs        = localToEpochMs(addDays(date, 1), checkOutHour, timezone);

  const discoveryWindowOpenMs  = localToEpochMs('2026-04-15', checkInHour, timezone);
  const discoveryWindowCloseMs = localToEpochMs('2026-12-31', checkOutHour, timezone);

  // Discovery window: date ± weeks at midnight in local timezone (keepInputTime = true)
  const discoveryOpenMs   = localToEpochMs(addDays(date, -21), 0, timezone);
  const discoveryCloseMs  = localToEpochMs(addDays(date,   7), 0, timezone);

  // Reservation window: passes release 2 days before the visit at 7am local (bcgov/reserve-rec-public#836)
  const reservationOpenMs = localToEpochMs(addDays(date, -2), 7, timezone);

  return {
    isDiscoverable: true,
    isReservable: true,
    maxDailyInventory: activitySubType == 'TRAIL' ? 4 : 1,
    minDailyInventory: 1,
    temporalAnchors: {
      checkInTime:          checkInMs,
      checkOutTime:         checkOutMs,
      discoveryWindowClose: discoveryWindowCloseMs,
      discoveryWindowOpen:  discoveryWindowOpenMs,
      noShowTime:           noShowMs,
    },
    temporalWindows: {
      discoveryWindow: {
        close: discoveryCloseMs,
        id: 'discoveryWindow',
        label: 'Discovery Window',
        open: discoveryOpenMs,
      },
      reservationWindow: {
        close: checkOutMs,
        id: 'reservationWindow',
        label: 'Reservation Window',
        open: reservationOpenMs,
      },
    },
  };
}

function resolveSubActivityPassType(activity, product) {
  let activitySubType = "VEHICLE";
  if (activity.activitySubType == "vehicleParking") {
    activitySubType = "VEHICLE"
  }
  if (activity.activitySubType == "trailUse") {
    activitySubType = "TRAIL"
  }
  if (activity.activitySubType == "backcountry") {
    activitySubType = "PERMIT"
  }
  
  let passType = "AM";
  if (product.displayName.includes("- AM")) {
    passType = "AM"
  }
  if (product.displayName.includes("- PM")) {
    passType = "PM"
  }
  if (product.displayName.includes("- DAY")) {
    passType = "ALL_DAY"
  }
  if(product.displayName.includes("Backcountry Camping")) {
    passType = "PERMIT"
  }

  return { activitySubType, passType }
}

// ─────────────────────────────────────────────────────────────────────────────
// Item builders
// ─────────────────────────────────────────────────────────────────────────────

function buildCollectionItem(collectionId, geozone) {
  const ts = now();
  return {
    pk: 'collection',
    sk: collectionId,
    schema: 'collection',
    collectionId,
    displayName: geozone.displayName,
    description: geozone.description || null,
    adminNotes: '',
    isVisible: geozone.isVisible,
    searchTerms: geozone.searchTerms || [],
    version: 1,
    creationDate: ts,
    lastUpdated: ts,
  };
}

function buildGeozoneItems(collectionId, geozone) {
  const ts = now();

  // Convert {lat, lng} → GeoJSON-style {coordinates: [lng, lat], type: 'point'}
  // const location = {
  //   coordinates: [geozone.location.lng, geozone.location.lat],
  //   type: 'point',
  // };

  // Convert {ne, sw} → OpenSearch envelope {coordinates: [[nw_lng, nw_lat], [se_lng, se_lat]], type: 'envelope'}
  // OpenSearch envelope = top-left (NW) → bottom-right (SE)
  // const { ne, sw } = geozone.envelope;
  // const envelope = {
  //   coordinates: [
  //     [Math.min(ne.lng, sw.lng), Math.max(ne.lat, sw.lat)], // NW / top-left
  //     [Math.max(ne.lng, sw.lng), Math.min(ne.lat, sw.lat)], // SE / bottom-right
  //   ],
  //   type: 'envelope',
  // };

  const geozoneItem = {
    pk: `geozone::${collectionId}`,
    sk: String(geozone.id),
    schema: 'geozone',
    collectionId,
    geozoneId: geozone.id,
    identifier: geozone.id,
    displayName: geozone.displayName,
    description: geozone.description || null,
    adminNotes: '',
    // location,
    // envelope,
    timezone: geozone.timezone,
    isVisible: geozone.isVisible,
    minMapZoom: geozone.minMapZoom,
    maxMapZoom: geozone.maxMapZoom,
    imageUrl: geozone.imageUrl,
    parkLink: geozone.parkLink || null,
    searchTerms: geozone.searchTerms || [],
    version: 1,
    creationDate: ts,
    lastUpdated: ts,
  };

  const counterItem = {
    pk: `geozone::${collectionId}`,
    sk: 'counter',
    counterValue: geozone.id,
  };

  return [geozoneItem, counterItem];
}

function buildFacilityItems(collectionId, facilities) {
  const ts = now();
  const items = [];

  // Track max id per facilityType for counter
  const maxIds = {};

  for (const facility of facilities) {
    items.push({
      pk: `facility::${collectionId}`,
      sk: `${facility.type}::${facility.id}`,
      schema: 'facility',
      collectionId,
      facilityType: facility.type,
      facilitySubType: facility.facilitySubType,
      facilityId: facility.id,
      identifier: facility.id,
      displayName: facility.displayName,
      location: { coordinates: [facility.location.lng, facility.location.lat], type: 'point' },
      timezone: facility.timezone,
      minMapZoom: facility.minMapZoom,
      maxMapZoom: facility.maxMapZoom,
      isVisible: facility.isVisible,
      isOpen: facility.isOpen,
      passesRequired: facility.passesRequired,
      searchTerms: [],
      showOnMap: true,
      version: 1,
      creationDate: ts,
      lastUpdated: ts,
    });

    maxIds[facility.type] = Math.max(maxIds[facility.type] || 0, facility.id);
  }

  // One counter per facilityType
  for (const [type, maxId] of Object.entries(maxIds)) {
    items.push({
      pk: `facility::${collectionId}::${type}`,
      sk: 'counter',
      counterValue: maxId,
    });
  }

  return items;
}

function buildActivityItems(collectionId, facilities) {
  const ts = now();
  const items = [];
  const maxIds = {};

  for (const facility of facilities) {
    for (const activity of facility.activities) {
      items.push({
        pk: `activity::${collectionId}`,
        sk: `${activity.type}::${activity.id}`,
        schema: 'activity',
        collectionId,
        activityType: activity.type,
        activitySubType: activity.activitySubType || null,
        activityId: activity.id,
        identifier: activity.id,
        displayName: activity.displayName,
        version: 1,
        creationDate: ts,
        lastUpdated: ts,
        globalId: randomUUID(),
      });

      maxIds[activity.type] = Math.max(maxIds[activity.type] || 0, activity.id);
    }
  }

  for (const [type, maxId] of Object.entries(maxIds)) {
    items.push({
      pk: `activity::${collectionId}::${type}`,
      sk: 'counter',
      counterValue: maxId,
    });
  }

  return items;
}

function buildProductItems(collectionId, facilities) {
  const ts = now();
  const items = [];

  for (const facility of facilities) {
    for (const activity of facility.activities) {
      if (activity.products.length === 0) continue; // no products — skip counter too
      const maxId = Math.max(...activity.products.map(p => p.id));

      for (const product of activity.products) {
        // Returns either VEHICLE or TRAIL for activitySubType, and either AM, PM, or ALL_DAY for passType
        const { activitySubType, passType } = resolveSubActivityPassType(activity, product);
        const backcountryFeePolicy = resolveBackcountryRegistrationFeePolicy(collectionId);

        const changePolicies = {
          'ALL_DAY': 'policy::change::1',
          'AM': 'policy::change::1',
          'PM': 'policy::change::1',
          'PERMIT': 'policy::change::2'
        }

        const partyPolicies = {
          'VEHICLE': 'policy::party::1',
          'TRAIL': 'policy::party::2',
          'PERMIT': 'policy::party::3'
        }

        const feePolicies = {
          'ALL_DAY': 'policy::reservation::1',
          'AM': 'policy::reservation::1',
          'PM': 'policy::reservation::1',
          'PERMIT': backcountryFeePolicy?.pk
        }

        const reservationPolicies = {
          'ALL_DAY': 'policy::reservation::1',
          'AM': 'policy::reservation::2',
          'PM': 'policy::reservation::3',
          'PERMIT': 'policy::reservation::4'
        }

        const changePolicy = changePolicies[passType];
        const partyPolicy = partyPolicies[activitySubType];
        const feePolicy = feePolicies[passType];
        const reservationPolicy = reservationPolicies[passType];

        items.push({
          pk: `product::${collectionId}::${activity.type}::${activity.id}`,
          sk: String(product.id),
          schema: 'product',
          collectionId,
          activityType: activity.type,
          activityId: activity.id,
          productId: product.id,
          identifier: product.id,
          displayName: product.displayName,
          rangeStart: product.startDate,
          rangeEnd: product.endDate,
          timezone: product.timezone,
          // Asset list drives inventoryPool creation — one pass asset
          assetList: [
            {
              primaryKey: { pk: 'asset::pass::1', sk: 'v1' },
              allocationType: 'fixed',
              quantity: product.capacity,
            }
          ],
          isVisible: product.isVisible,
          passesRequired: product.passesRequired,
          qrCodeEnabled: product.qrCodeEnabled,
          changePolicy:      { primaryKey: { pk: changePolicy,      sk: 'v1' } },
          feePolicy:         { primaryKey: { pk: feePolicy,         sk: 'v1' } },
          partyPolicy:       { primaryKey: { pk: partyPolicy,       sk: 'v1' } },
          reservationPolicy: {
            isDiscoverable: true,
            isReservable: true,
            maxTotalDays: 14,
            minTotalDays: 1,
            primaryKey: { pk: reservationPolicy, sk: 'v1' },
          },
          version: 1,
          creationDate: ts,
          lastUpdated: ts,
          globalId: randomUUID(),
        });
      }

      items.push({
        pk: `product::${collectionId}::${activity.type}::${activity.id}`,
        sk: 'counter',
        counterValue: maxId,
      });
    }
  }

  return items;
}

function resolveBackcountryRegistrationFeePolicy(collectionId) {
  const fee_2_parks = ['bcparks_206', 'bcparks_250', 'bcparks_9398', 'bcparks_4', 'bcparks_1'];
  const fee_3_parks = ['bcparks_5'];

  if (fee_3_parks.includes(collectionId)) {
    // Mount Assiniboine Park (bcparks_5)
    return BACKCOUNTRYCAMP_POLICY_FEE_3;
  }

  if (fee_2_parks.includes(collectionId)) {
    // Bugaboo Park (bcparks_206), Cape Scott Park (bcparks_250), Juan de Fuca Park (bcparks_9398), Kokanee Glacier Park (bcparks_4), Strathcona Park (bcparks_1)
    return BACKCOUNTRYCAMP_POLICY_FEE_2;
    
  }
  
  // fee_1_parks
  return BACKCOUNTRYCAMP_POLICY_FEE_1;
}

function buildProductDateItems(collectionId, facilities) {
  const ts = now();
  const items = [];

  for (const facility of facilities) {
    for (const activity of facility.activities) {
      for (const product of activity.products) {
        const dates = buildDateRange(
          product.startDate,
          product.endDate,
          product?.weekdays,
          product?.holidays,
        );
        for (const date of dates) {
          const { activitySubType, passType } = resolveSubActivityPassType(activity, product);
          const activityTypePrefix = activity.type.toUpperCase();
          const partyPolicy = activity.activitySubType ? `${activityTypePrefix}_POLICY_PARTY__${activitySubType}` : `${activityTypePrefix}_POLICY_PARTY}`;
          const reservationPolicy = passType === "PERMIT" ? `${activityTypePrefix}_POLICY_RESERVATION_DATE_RULES` : `${activityTypePrefix}_POLICY_RESERVATION_DATE_RULES__${passType}`;
          const feePolicy = passType === "PERMIT" ? resolveBackcountryRegistrationFeePolicy(collectionId) : `${activityTypePrefix}_POLICY_FEE`

          items.push({
            pk: `productDate::${collectionId}::${activity.type}::${activity.id}::${product.id}`,
            sk: date,
            schema: 'productDate',
            collectionId,
            activityType: activity.type,
            activityId: activity.id,
            productId: product.id,
            date,
            displayName: `${product.displayName} - ${date}`,
            assetList: [
              {
                primaryKey: { pk: 'asset::pass::1', sk: 'v1' },
                allocationType: 'fixed',
                quantity: product.capacity,
              }
            ],
            changePolicy:      `${activityTypePrefix}_POLICY_CHANGE`,
            feePolicy:         feePolicy,
            partyPolicy:       partyPolicy,
            reservationPolicy: reservationPolicy,
            reservationContext: computeReservationContext(date, product.timezone, passType, activitySubType),
            availabilityEstimationPattern: null,
            version: 1,
            creationDate: ts,
            lastUpdated: ts,
            globalId: randomUUID(),
          });
        }
      }
    }
  }

  return items;
}

function buildInventoryPoolItems(collectionId, facilities) {
  const ts = now();
  const items = [];

  for (const facility of facilities) {
    for (const activity of facility.activities) {
      for (const product of activity.products) {
        const dates = buildDateRange(
          product.startDate,
          product.endDate,
          product?.weekdays,
          product?.holidays,
        );
        const productDatePk = `productDate::${collectionId}::${activity.type}::${activity.id}::${product.id}`;

        for (const date of dates) {
          const assetRef = {
            primaryKey: { pk: 'asset::pass::1', sk: 'v1' },
            allocationType: 'fixed',
            quantity: product.capacity,
          };

          items.push({
            pk: `inventoryPool::${collectionId}::${activity.type}::${activity.id}::${product.id}::${date}`,
            sk: 'asset::pass::1::v1',
            schema: 'inventoryPool',
            collectionId,
            date,
            assetRef,
            allocationType: 'fixed',
            productDateRef: {
              pk: productDatePk,
              sk: date,
            },
            productDateVersion: 1,
            capacity: product.capacity,
            availability: product.capacity,
            availabilityEstimationPattern: null,
            version: 1,
            creationDate: ts,
            lastUpdated: ts,
            globalId: randomUUID(),
          });
        }
      }
    }
  }

  return items;
}

/**
 * Builds a single relationship item.
 * The GSI (gsipk/gsisk) enables reverse lookups without a second record.
 */
function buildRelationshipItem(pk1, sk1, schema1, pk2, sk2, schema2) {
  const ts = now();
  return {
    pk: `rel::${pk1}::${sk1}`,
    sk: `${pk2}::${sk2}`,
    gsipk: `rel::${pk2}::${sk2}`,
    gsisk: `${pk1}::${sk1}`,
    schema: 'relationship',
    schema1,
    schema2,
    pk1,
    sk1,
    pk2,
    sk2,
    version: 1,
    creationDate: ts,
    lastUpdated: ts,
  };
}

function buildRelationshipItems(collectionId, geozone) {
  const items = [];
  const gPk = `geozone::${collectionId}`;
  const gSk = String(geozone.id);

  for (const facility of geozone.facilities) {
    const fPk = `facility::${collectionId}`;
    const fSk = `${facility.type}::${facility.id}`;

    // geozone -> facility
    items.push(buildRelationshipItem(gPk, gSk, 'geozone', fPk, fSk, 'facility'));

    for (const activity of facility.activities) {
      const aPk = `activity::${collectionId}`;
      const aSk = `${activity.type}::${activity.id}`;

      // geozone -> activity
      items.push(buildRelationshipItem(gPk, gSk, 'geozone', aPk, aSk, 'activity'));

      // facility -> activity
      items.push(buildRelationshipItem(fPk, fSk, 'facility', aPk, aSk, 'activity'));

      // activity -> product
      for (const product of activity.products) {
        const pPk = `product::${collectionId}::${activity.type}::${activity.id}`;
        items.push(buildRelationshipItem(aPk, aSk, 'activity', pPk, String(product.id), 'product'));
      }
    }
  }

  return items;
}

// ─────────────────────────────────────────────────────────────────────────────
// Batch write
// ─────────────────────────────────────────────────────────────────────────────

async function batchWriteItems(items) {
  for (let i = 0; i < items.length; i += MAX_BATCH_SIZE) {
    const chunk = items.slice(i, i + MAX_BATCH_SIZE);
    const params = {
      RequestItems: {
        [TABLE_NAME]: chunk.map(item => ({ PutRequest: { Item: item } }))
      }
    };
    await dynamodb.batchWrite(params).promise();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────────────────────────

async function run() {
  let configs = Array.isArray(SEED_CONFIG) ? SEED_CONFIG : [SEED_CONFIG];

  // COLLECTION_IDS=bcparks_15,bcparks_7 seeds just those collections. Seeding a
  // bc reg: 'bcparks_8,bcparks_363,bcparks_19,bcparks_24,bcparks_33,bcparks_143,bcparks_163,bcparks_198,bcparks_199,bcparks_206,bcparks_237,bcparks_247,bcparks_250,bcparks_252,bcparks_253,bcparks_258,bcparks_287,bcparks_338,bcparks_365,bcparks_377,bcparks_382,bcparks_384,bcparks_6093,bcparks_6197,bcparks_9398,bcparks_9512'
  // shared environment one collection at a time keeps a run from overwriting
  // records that belong to another park.
  const only = (process.env.COLLECTION_IDS || '')
    .split(',')
    .map(id => id.trim())
    .filter(Boolean);
  if (only.length) {
    configs = configs.filter(c => only.includes(c.collectionId));
    const missing = only.filter(id => !configs.some(c => c.collectionId === id));
    if (missing.length) {
      console.error(`No SEED_CONFIG entry for: ${missing.join(', ')}`);
      process.exit(1);
    }
  }
  const startTime = new Date().getTime();
  let totalWritten = 0;

  for (const { collectionId, geozone } of configs) {
    console.log(`\nSeeding collection: ${collectionId}`);

    try {
      // Build all items
      const collectionItem    = buildCollectionItem(collectionId, geozone);
      const geozoneItems      = buildGeozoneItems(collectionId, geozone);
      const facilityItems     = buildFacilityItems(collectionId, geozone.facilities);
      const activityItems     = buildActivityItems(collectionId, geozone.facilities);
      const productItems      = buildProductItems(collectionId, geozone.facilities);
      const productDateItems  = buildProductDateItems(collectionId, geozone.facilities);
      const inventoryItems    = buildInventoryPoolItems(collectionId, geozone.facilities);
      const relationshipItems = buildRelationshipItems(collectionId, geozone);

      const allItems = [
        collectionItem,
        ...geozoneItems,
        ...facilityItems,
        ...activityItems,
        ...productItems,
        ...productDateItems,
        ...inventoryItems,
        ...relationshipItems,
      ];

      console.log(`\n  Items to write:`);
      console.log(`    Collection:           1`);
      console.log(`    Geozone + counter:    ${geozoneItems.length}`);
      console.log(`    Facility + counters:  ${facilityItems.length}`);
      console.log(`    Activity + counters:  ${activityItems.length}`);
      console.log(`    Product + counters:   ${productItems.length}`);
      console.log(`    ProductDates:         ${productDateItems.length}`);
      console.log(`    InventoryPools:       ${inventoryItems.length}`);
      console.log(`    Relationships:        ${relationshipItems.length}`);
      console.log(`    ─────────────────────`);
      console.log(`    Total:                ${allItems.length}\n`);

      // Write in batches of 25
      for (let i = 0; i < allItems.length; i += MAX_BATCH_SIZE) {
        updateConsoleProgress(startTime, `Writing ${collectionId}`, 1, i + 1, allItems.length);
        const chunk = allItems.slice(i, i + MAX_BATCH_SIZE);
        const params = {
          RequestItems: {
            [TABLE_NAME]: chunk.map(item => ({ PutRequest: { Item: item } }))
          }
        };
        await dynamodb.batchWrite(params).promise();
      }

      updateConsoleProgress(startTime, `Writing ${collectionId}`, 1, allItems.length, allItems.length);
      totalWritten += allItems.length;
      console.log(`  ${allItems.length} items written for ${collectionId}.`);

    } catch (error) {
      errorConsoleUpdates(error);
      console.error(`\nSeed failed for ${collectionId}:`, error.message);
      process.exit(1);
    }
  }

  finishConsoleUpdates();
  console.log(`\nDone. ${totalWritten} total items written to ${TABLE_NAME}.`);
}

run();
