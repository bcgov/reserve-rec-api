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
 *   - facilityId (optional): Filter by specific activity/facility ID
 */

const {
  requestIdentity, logger, sendResponse, handleCORS, Exception, checkAuthContext, checkRequestedFacilityKeys, permittedFacilityKeys,
} = require("/opt/base");
const { runQuery, getOne, TRANSACTIONAL_DATA_TABLE_NAME, REFERENCE_DATA_TABLE_NAME } = require("/opt/dynamodb");
const { getActivityFacilityLinks, getRelationshipsByPk } = require("../../../common/relationship-utils");

// Fields search doesn't return to scoped callers; dropped until bcgov/reserve-rec-admin#501 sets the list.
const HIDDEN_FROM_SCOPED = ['phoneNumber', 'streetAddress', 'provinceTerritory', 'country', 'postalCode'];

exports.handler = async (event, context) => {
  logger.info("Daily Passes Report GET:", requestIdentity(event));

  const corsResponse = handleCORS(event, context);
  if (corsResponse) return corsResponse;

  try {
    // Extract and validate query params
    const params = event?.queryStringParameters || {};
    const { collectionId, facilityId, arrivalDate } = params;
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
      : (await fetchDayUseActivities(collectionId, facilityId)).map((activity) => ({ ...activity, collectionId }));

    if (!activities.length) {
      return sendResponse(200, {
        items: [],
        count: 0,
        collectionId,
        arrivalDate
      }, "Success", null, context);
    }

    // Fetch bookings for each activity on the given date
    const allBookings = [];
    const parkNames = new Map();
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
      const bookings = scoped
        ? activityBookings.filter((booking) => booking.facilityKeys?.some((key) => facilityKeys.includes(key)))
        : activityBookings;

      // Resolve facility display name from the activity's linked facilities
      const facilityDisplayName = await resolveFacilityDisplayName(activityCollectionId, activity);

      // Add facility display name and park name to each booking
      bookings.forEach(booking => {
        booking._facilityDisplayName = facilityDisplayName;
        booking._parkName = parkNames.get(activityCollectionId);
      });

      allBookings.push(...bookings);
    }

    // Format response with all CSV fields
    const formattedBookings = allBookings.map((booking) => {
      const row = formatBookingForReport(booking, booking._parkName);
      if (scoped) HIDDEN_FROM_SCOPED.forEach((field) => delete row[field]);
      return row;
    });

    return sendResponse(200, {
      items: formattedBookings,
      count: formattedBookings.length,
      collectionId,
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
    const res = await getRelationshipsByPk(`rel::facility::${facilityKey}`, "activity", { paginated: false });
    for (const { pk2, sk2 } of res?.items || []) {
      const [activityType, activityId] = sk2?.split("::") || [];
      if (activityType !== "dayuse") continue;
      const collectionId = pk2.slice("activity::".length);
      activities.set(`${pk2}::${sk2}`, { collectionId, activityType, activityId });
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
    const result = await runQuery(queryObj);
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
 * Fetches day-use activities for a collection, optionally filtered by activityId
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

    const result = await runQuery(queryObj);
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

    const result = await runQuery(queryObj);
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
 * Resolves the facility display name from the activity's facility relationships
 * Returns the first facility's displayName, or empty string if none found
 */
async function resolveFacilityDisplayName(collectionId, activity) {
  try {
    const [facilityRef] = await getActivityFacilityLinks(collectionId, activity.activityType, activity.activityId);
    if (!facilityRef) {
      return '';
    }
    const facilityPk = facilityRef.pk;
    const facilitySk = facilityRef.sk;

    // Fetch the facility record
    const queryObj = {
      TableName: REFERENCE_DATA_TABLE_NAME,
      KeyConditionExpression: "pk = :pk AND sk = :sk",
      ExpressionAttributeValues: {
        ":pk": { S: facilityPk },
        ":sk": { S: facilitySk },
      },
    };

    const result = await runQuery(queryObj);
    const facility = result.items?.[0];
    return facility?.displayName || '';
  } catch (error) {
    logger.warn("Could not resolve facility display name:", error);
    return '';
  }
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
