/**
 * Daily Passes Report - GET /reports/daily-passes
 *
 * Returns day-use booking data for a specific park and arrival date,
 * formatted for CSV export.
 *
 * Query Parameters:
 *   - facilityKeys: Comma-separated facility keys (collectionId::facilityType::facilityId).
 *     Park Staff and Park Operator must send these, all in their scope (#683).
 *   - collectionId: Park identifier (e.g., "bcparks_123"), required without facilityKeys
 *   - arrivalDate (required): Date in YYYY-MM-DD format
 */

const {
  requestIdentity, logger, sendResponse, handleCORS, Exception, checkAuthContext, checkRequestedFacilityKeys, permittedFacilityKeys,
} = require("/opt/base");
const { runQuery, getOne, TRANSACTIONAL_DATA_TABLE_NAME, REFERENCE_DATA_TABLE_NAME } = require("/opt/dynamodb");
const { getActivityFacilityLinks, getFacilityActivityLinks } = require("../../../common/relationship-utils");

// Columns scoped callers get. No phone or address, matching search, until bcgov/reserve-rec-admin#501 sets the list.
// A new column in formatBookingForReport stays hidden from them until it is added here.
const SCOPED_COLUMNS = [
  'accountName', 'emailAddress', 'licensePlate', 'reservationNumber', 'transactionStatus', 'park', 'facility',
  'arrivalDate', 'passType', 'vehiclePassReservedCount', 'vehiclePassCancelledCount', 'trailPassesReservedCount',
  'trailPassesCancelledCount',
];

exports.handler = async (event, context) => {
  logger.info("Daily Passes Report GET:", requestIdentity(event));

  const corsResponse = handleCORS(event, context);
  if (corsResponse) return corsResponse;

  try {
    // Extract and validate query params
    const params = event?.queryStringParameters || {};
    const { collectionId, arrivalDate } = params;
    const facilityKeys = params.facilityKeys ? params.facilityKeys.split(',').map((key) => key.trim()) : null;

    // Without the superadmin permission value, the report is limited to the requested facilities.
    let scoped = false;
    if (facilityKeys) {
      const authContext = checkRequestedFacilityKeys(event, 'parkStaff', facilityKeys);
      scoped = permittedFacilityKeys(authContext) !== null;
    } else {
      if (!collectionId) {
        throw new Exception("collectionId or facilityKeys is required", { code: 400 });
      }
      // Require at least 'staff' tier for this collection; superadmins always pass
      checkAuthContext(event, 'staff', collectionId);
    }

    if (!arrivalDate) {
      throw new Exception("arrivalDate is required", { code: 400 });
    }

    // Validate date format (YYYY-MM-DD)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(arrivalDate)) {
      throw new Exception("arrivalDate must be in YYYY-MM-DD format", { code: 400 });
    }

    // Fetch day-use activities for the facilities, or for this collection
    const activities = facilityKeys
      ? await fetchFacilityDayUseActivities(facilityKeys)
      : (await fetchDayUseActivities(collectionId)).map((activity) => ({ ...activity, collectionId }));

    if (!activities.length) {
      return sendResponse(200, {
        items: [],
        count: 0,
        collectionId,
        ...(facilityKeys && { facilityKeys }),
        arrivalDate
      }, "Success", null, context);
    }

    // Fetch bookings for each activity on the given date
    const allBookings = [];
    const parkNames = new Map();
    const facilityNames = new Map();
    for (const activity of activities) {
      const activityCollectionId = activity.collectionId;
      if (!parkNames.has(activityCollectionId)) {
        parkNames.set(activityCollectionId, await resolveCollectionDisplayName(activityCollectionId));
      }
      // Products are part of the booking pk — must iterate per product
      const products = await fetchProductsForActivity(activityCollectionId, activity.activityType, activity.activityId);
      const activityBookings = [];
      for (const product of products) {
        const productBookings = await fetchBookingsForActivity(
          activityCollectionId,
          activity.activityType,
          activity.activityId,
          product.sk,
          arrivalDate
        );
        activityBookings.push(...productBookings);
      }
      // A facility request means the same for every role: only bookings at those facilities.
      // Keyless bookings show up only when asking by park.
      const bookings = facilityKeys
        ? activityBookings.filter((booking) => booking.facilityKeys?.some((key) => facilityKeys.includes(key)))
        : activityBookings;

      // Label with the requested facility the booking matched; by park, with the activity's linked facility.
      const activityFacilityName = facilityKeys || !bookings.length
        ? ''
        : await resolveActivityFacilityDisplayName(facilityNames, activityCollectionId, activity);
      for (const booking of bookings) {
        const matchedKey = facilityKeys && booking.facilityKeys.find((key) => facilityKeys.includes(key));
        booking._facilityDisplayName = matchedKey
          ? await resolveFacilityDisplayName(facilityNames, ...facilityKeyToPkSk(matchedKey))
          : activityFacilityName;
        booking._parkName = parkNames.get(activityCollectionId);
      }

      allBookings.push(...bookings);
    }

    // Format response with all CSV fields
    const formattedBookings = allBookings.map((booking) => {
      const row = formatBookingForReport(booking, booking._parkName);
      return scoped ? Object.fromEntries(SCOPED_COLUMNS.map((column) => [column, row[column]])) : row;
    });

    return sendResponse(200, {
      items: formattedBookings,
      count: formattedBookings.length,
      collectionId,
      ...(facilityKeys && { facilityKeys }),
      arrivalDate
    }, "Success", null, context);

  } catch (error) {
    logger.error("Error in Daily Passes Report GET:", error);
    return sendResponse(
      Number(error?.code) || 400,
      error?.data || null,
      error?.msg || "Error",
      error?.error || error,
      context
    );
  }
};

/**
 * Day-use activities linked to any of the facilities, once each, read from the facility rel items.
 */
async function fetchFacilityDayUseActivities(facilityKeys) {
  const activities = new Map();
  for (const facilityKey of facilityKeys) {
    for (const { pk, sk } of await getFacilityActivityLinks(facilityKey)) {
      const [activityType, activityId] = sk.split("::");
      if (activityType !== "dayuse") continue;
      const collectionId = pk.slice("activity::".length);
      activities.set(`${pk}::${sk}`, { collectionId, activityType, activityId });
    }
  }
  return [...activities.values()];
}

/**
 * Fetches all products for a given activity
 */
async function fetchProductsForActivity(collectionId, activityType, activityId) {
  try {
    const queryObj = {
      TableName: REFERENCE_DATA_TABLE_NAME,
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: {
        ":pk": { S: `product::${collectionId}::${activityType}::${activityId}` },
      },
    };
    const result = await runQuery(queryObj, null, null, false);
    return result.items || [];
  } catch (error) {
    logger.error("Error fetching products:", error);
    throw new Exception("Error fetching products", {
      code: 400,
      error: error.message || String(error),
    });
  }
}

/**
 * Fetches day-use activities for a collection
 */
async function fetchDayUseActivities(collectionId) {
  try {
    const queryObj = {
      TableName: REFERENCE_DATA_TABLE_NAME,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :activityType)",
      ExpressionAttributeValues: {
        ":pk": { S: `activity::${collectionId}` },
        ":activityType": { S: "dayuse" },
      },
    };

    const result = await runQuery(queryObj, null, null, false);
    return result.items || [];
  } catch (error) {
    logger.error("Error fetching day-use activities:", error);
    throw new Exception("Error fetching activities", {
      code: 400,
      error: error.message || String(error),
    });
  }
}

/**
 * Fetches bookings for a specific activity+product on a given date
 */
async function fetchBookingsForActivity(collectionId, activityType, activityId, productId, arrivalDate) {
  try {
    const queryObj = {
      TableName: TRANSACTIONAL_DATA_TABLE_NAME,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
      ExpressionAttributeValues: {
        ":pk": { S: `booking::${collectionId}::${activityType}::${activityId}::${productId}` },
        ":sk": { S: arrivalDate },
      },
    };

    const result = await runQuery(queryObj, null, null, false);
    return result.items || [];
  } catch (error) {
    logger.error("Error fetching bookings:", error);
    throw new Exception("Error fetching bookings", {
      code: 400,
      error: error.message || String(error),
    });
  }
}

/**
 * Resolves the display name for a collection (park)
 */
async function resolveCollectionDisplayName(collectionId) {
  try {
    const collection = await getOne('collection', collectionId);
    return collection?.displayName ? `${collection.displayName} (${collectionId})` : collectionId;
  } catch (error) {
    logger.warn("Could not resolve collection display name:", error);
    return collectionId;
  }
}

/**
 * "bcparks_7::trail::9" -> ["facility::bcparks_7", "trail::9"]
 */
function facilityKeyToPkSk(facilityKey) {
  const [collectionId, ...rest] = facilityKey.split("::");
  return [`facility::${collectionId}`, rest.join("::")];
}

/**
 * The activity's first linked facility's displayName, or empty string if none found
 */
async function resolveActivityFacilityDisplayName(cache, collectionId, activity) {
  try {
    const [facilityRef] = await getActivityFacilityLinks(collectionId, activity.activityType, activity.activityId);
    return facilityRef ? await resolveFacilityDisplayName(cache, facilityRef.pk, facilityRef.sk) : '';
  } catch (error) {
    logger.warn("Could not resolve facility display name:", error);
    return '';
  }
}

/**
 * A facility's displayName, looked up once per request; empty string if it can't be read
 */
async function resolveFacilityDisplayName(cache, pk, sk) {
  const id = `${pk}::${sk}`;
  if (!cache.has(id)) {
    cache.set(id, runQuery({
      TableName: REFERENCE_DATA_TABLE_NAME,
      KeyConditionExpression: "pk = :pk AND sk = :sk",
      ExpressionAttributeValues: { ":pk": { S: pk }, ":sk": { S: sk } },
    }).then((result) => result.items?.[0]?.displayName || '').catch((error) => {
      logger.warn("Could not resolve facility display name:", error);
      return '';
    }));
  }
  return cache.get(id);
}

/**
 * Formats a booking record for the CSV report
 */
function formatBookingForReport(booking, parkName) {
  const partyInfo = booking.partyInformation || {};
  const namedOccupant = booking.namedOccupant || {};
  const contactInfo = namedOccupant.contactInfo || {};
  const vehicleInfo = booking.vehicleInformation?.[0] || {};

  const isVehiclePass = booking.activitySubType === 'vehicleParking';
  const isTrailPass = booking.activitySubType === 'trailUse';

  // Calculate trail pass count from party information
  const trailCount = isTrailPass
    ? (partyInfo.adult || 0) + (partyInfo.child || 0) + (partyInfo.senior || 0) + (partyInfo.youth || 0)
    : 0;

  // Map booking status to transaction status
  let transactionStatus;
  switch (booking.status) {
    case 'confirmed':
      transactionStatus = 'Reserved';
      break;
    case 'cancelled':
      transactionStatus = 'Cancelled';
      break;
    default:
      transactionStatus = booking.status || '';
  }

  return {
    accountName: `${namedOccupant.firstName || ''} ${namedOccupant.lastName || ''}`.trim(),
    emailAddress: contactInfo.email || '',
    phoneNumber: contactInfo.mobilePhone || contactInfo.homePhone || '',
    streetAddress: contactInfo.streetAddress || '',
    provinceTerritory: contactInfo.province || '',
    country: contactInfo.country || '',
    postalCode: contactInfo.postalCode || '',
    licensePlate: vehicleInfo.licensePlate || '',
    reservationNumber: booking.bookingId || booking.globalId || '',
    transactionStatus: transactionStatus,
    park: parkName,
    facility: booking._facilityDisplayName || booking.displayName || '',
    arrivalDate: booking.startDate || '',
    passType: isVehiclePass ? 'Vehicle' : isTrailPass ? 'Trail' : '',
    vehiclePassReservedCount: isVehiclePass && booking.status === 'confirmed' ? 1 : 0,
    vehiclePassCancelledCount: 0, // MVP: always 0
    trailPassesReservedCount: isTrailPass && booking.status === 'confirmed' ? trailCount : 0,
    trailPassesCancelledCount: 0, // MVP: always 0
  };
}
