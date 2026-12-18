// Create new booking
const { Exception, logger, sendResponse, getRequestClaimsFromEvent, requestIdentity } = require("/opt/base");
const { createBooking, formatBookingResponsePublic, } = require("../methods");
const { validateBookingDates } = require("../dates");
const { batchTransactData, isTransactionConflict } = require("/opt/dynamodb");
const { parseAdmissionCookie, validateToken } = require('../../waiting-room/utils/token');
const { getHmacSigningKey } = require('../../waiting-room/utils/secrets');
const { getQueueMeta, getQueueEntry, buildQueueId, getActiveMode2Meta } = require('../../waiting-room/utils/dynamodb');
const { isAdmissionSuperseded } = require('../../waiting-room/utils/session');
const { offeringFor, admissionSatisfies } = require('../../waiting-room/utils/offerings');
const { GENERIC_FAILURE_MESSAGE, refused } = require('../refusals');

const ADMISSION_REFUSALS = {
  OFFERING_MISMATCH: 'Admission is for a different waiting room',
  MODE1_QUEUE_OPEN: 'This facility and date have their own waiting room',
  MODE2_REQUIRED: 'Admission is for a different waiting room',
  FACILITY_MISMATCH: 'Admission is locked to a different facility',
  DATE_MISMATCH: 'Admission is locked to a different date',
};

const waitingRoomUnavailable = () =>
  refused('waiting_room', "We couldn't confirm your place in the waiting room. Try again in a moment.", 503, { code: 'WAITING_ROOM_UNAVAILABLE' });

exports.handler = async (event, context) => {
  logger.info("Bookings POST Activated", requestIdentity(event));

  // Declared out here so the catch can inspect which transaction item failed its
  // ConditionExpression (inventory sold out, or the booking-hold dedup marker).
  let bookingRequestItems;

  try {
    // Get the query time

    const queryTime = new Date().toISOString();

    // Get relevant data from the event

    let body;
    try {
      body = JSON.parse(event?.body);
    } catch {
      throw refused("invalid", "Body must be valid JSON");
    }
    if (!body) {
      throw refused("invalid", "Body is required");
    }

    const collectionId = event?.pathParameters?.collectionId || event?.queryStringParameters?.collectionId || body?.collectionId;
    const activityType = event?.pathParameters?.activityType || event?.queryStringParameters?.activityType || body?.activityType;
    const activityId = event?.pathParameters?.activityId || event?.queryStringParameters?.activityId || body?.activityId;
    const productId = event?.pathParameters?.productId || event?.queryStringParameters?.productId || body?.productId;
    const startDate = event?.pathParameters?.startDate || event?.queryStringParameters?.startDate || body?.startDate;

    let endDate = event?.queryStringParameters?.endDate || body?.endDate;
    const quantity = parseInt(event?.queryStringParameters?.quantity || body?.quantity || '0', 10);

    if (!endDate) {
      endDate = startDate;
    }

    const claims = getRequestClaimsFromEvent(event);

    // Reject unauthenticated users - authentication required for booking creation
    if (!claims || !claims.sub) {
      throw refused("invalid", "Authentication required to create a booking", 401);
    }

    body['userId'] = claims.sub;
    body['endDate'] = endDate;

    // Validate required parameters
    const missingParams = [];
    if (!body) missingParams.push("body");
    if (!body.userId) missingParams.push("userId");
    if (!collectionId) missingParams.push("collectionId");
    if (!activityType) missingParams.push("activityType");
    if (!activityId) missingParams.push("activityId");
    if (!startDate) missingParams.push("startDate");
    if (!productId) missingParams.push("productId");
    if (!quantity) missingParams.push("quantity");

    if (missingParams.length > 0) {
      throw refused("invalid", `Cannot create booking - missing required parameter(s): ${missingParams.join(", ")}`);
    }

    validateBookingDates(startDate, endDate);

    if (quantity < 1) {
      throw refused("invalid", `Invalid quantity: ${quantity}`);
    }

    // Waiting room enforcement — only when the table is configured
    if (process.env.WAITING_ROOM_TABLE_NAME && process.env.HMAC_SIGNING_KEY_ARN) {
      let mode1Open = false;
      let mode2On = false;
      const facilityKey = `${collectionId}#${activityType}#${activityId}`;
      const offering = offeringFor(activityType);
      const queueId = buildQueueId(collectionId, activityType, activityId, startDate);

      try {
        const queueMeta = await getQueueMeta(queueId);
        mode1Open = !!(queueMeta && queueMeta.queueStatus !== 'closed');
        if (!mode1Open) {
          mode2On = !!(await getActiveMode2Meta(offering));
        }
      } catch (err) {
        // Fail closed: a throttled read under load must not skip admission.
        logger.error('Failed to check waiting room status:', err);
        throw waitingRoomUnavailable();
      }

      if (mode1Open || mode2On) {
        const cookieHeader = event.headers?.cookie || event.headers?.Cookie || '';
        const admissionToken = parseAdmissionCookie(cookieHeader, offering);

        if (!admissionToken) {
          throw refused('waiting_room', 'Waiting room required for this booking', 403, { waitingRoom: true, queueId });
        }

        let hmacKey;
        try {
          hmacKey = await getHmacSigningKey();
        } catch (err) {
          logger.error('Failed to retrieve HMAC key for admission validation:', err);
          throw new Exception('Internal error validating admission', { code: 500 });
        }

        const admissionPayload = validateToken(admissionToken, hmacKey);

        if (!admissionPayload) {
          throw refused('waiting_room', 'Invalid or expired admission token', 403, { waitingRoom: true, queueId });
        }

        if (admissionPayload.sid !== claims.sub) {
          throw refused('waiting_room', 'Admission token does not match authenticated user', 403, { code: 'USER_MISMATCH' });
        }

        const admission = admissionSatisfies(admissionPayload, { activityType, facilityKey, startDate, mode1Open });
        if (!admission.ok) {
          // Only an open Mode 1 queue can be joined from the booking's own params; sending the
          // client to a closed or missing one would bounce it straight back here.
          const redirect = mode1Open && !['FACILITY_MISMATCH', 'DATE_MISMATCH'].includes(admission.code)
            ? { waitingRoom: true, queueId } : {};
          throw refused('waiting_room', ADMISSION_REFUSALS[admission.code], 403, { ...redirect, code: admission.code });
        }

        // The token's fk and dk name the queue it was claimed in, Mode 1 or Mode 2.
        let entry;
        try {
          entry = await getQueueEntry(buildQueueId(...admissionPayload.fk.split('#'), admissionPayload.dk), claims.sub);
        } catch (err) {
          logger.error('Failed to read waiting room entry:', err);
          throw waitingRoomUnavailable();
        }
        if (entry && isAdmissionSuperseded(entry, admissionPayload)) {
          throw refused('waiting_room', 'This account claimed its admission in another browser', 403, { code: 'ADMISSION_SUPERSEDED' });
        }

        logger.info(`Admission validated for ${claims.sub} booking ${facilityKey}/${startDate}`);
      }
    }

    const created = await createBooking({
      ...body,
      collectionId,
      activityType,
      activityId,
      productId,
      startDate,
      endDate,
      invQuantity: quantity,
      userId: claims.sub,
      cognitoUsername: claims.username,
    });
    bookingRequestItems = created.requestItems;

    await batchTransactData(bookingRequestItems);

    const response = formatBookingResponsePublic(bookingRequestItems);
    if (created.holdLimits && response && typeof response === "object") {
      response.holdLimits = created.holdLimits;
    }

    // No confirmation SMS here: the opt-in only arrives with the complete request
    // (see methods.completeBooking()).

    // event=<name> as the first token so a metric filter can match without parsing prose.
    const bookingItem = bookingRequestItems?.find((item) => item?.data?.Item?.schema?.S === "booking");
    logger.info("event=hold_created", {
      bookingId: bookingItem?.data?.Item?.bookingId?.S,
      userId: claims.sub,
    });

    return sendResponse(200, response, "Success", null, context);

  } catch (error) {
    logger.error("Booking creation error:", error);

    let errorMessage = '';
    let statusCode;
    let refusal = error?.data?.refusal || error?.logRefusal || null;
    let lostWriteRace = isTransactionConflict(error);
    const cancellationReasons = error?.CancellationReasons || error?.cancellationReasons;

    if (error?.name === "TransactionCanceledException" && Array.isArray(cancellationReasons)) {
      cancellationReasons.forEach((reason, index) => {
        // Check if this specific transaction item failed its condition
        if (reason.Code === "ConditionalCheckFailed") {
          const itemObj = bookingRequestItems?.[index]?.data || bookingRequestItems?.[index];
          const item = itemObj?.Put?.Item || itemObj?.Update?.Key || itemObj?.Delete?.Key || itemObj?.Key || itemObj?.Item;
          const pkRaw = item?.pk?.S || item?.pk;
          const pk = typeof pkRaw === "string" ? pkRaw : "";

          if (pk.startsWith("bookinghold::")) {
            // Lost the atomic race with a concurrent create for the same
            // user/pass/date — same outcome as the sequential 409 guard.
            errorMessage = "You already have a booking for this pass. Cancel it before booking again.";
            statusCode = 409;
            refusal = "has_hold";
          } else if (pk.startsWith("inventoryPool::") || pk.startsWith("inventory::")) {
            errorMessage = "Booking item no longer available.";
            refusal = "sold_out";
          } else if (pk.startsWith("bookingDate::")) {
            errorMessage = "Error initializing the booking dates.";
            lostWriteRace = true;
          } else if (pk.startsWith("booking::")) {
            errorMessage = "Error creating the booking.";
            lostWriteRace = true;
          } else {
            errorMessage = "Transaction condition check failed.";
          }

          console.error(`Condition check failed on item index ${index} (${pk}): ${reason.Message || reason.Code}`);
        }
      });
    }

    if (isTransactionConflict(error)) {
      errorMessage = "This pass is in high demand right now. Please try again.";
      statusCode = 409;
    }

    if (lostWriteRace) {
      logger.warn("event=hold_conflict", { message: error?.message });
    } else if (refusal) {
      logger.info(`event=hold_refused_${refusal}`, error?.logFields || {
        message: errorMessage || error?.message,
        existingBookingId: error?.data?.existingBookingId,
      });
    } else {
      logger.error("event=hold_failed", { message: errorMessage || error?.message });
    }

    const unexpected = !(error instanceof Exception) && !Number(error?.code);
    const message = errorMessage || (unexpected ? GENERIC_FAILURE_MESSAGE : error?.message);
    const safeError = {
      name: error?.name,
      message,
      code: error?.code,
      cancellationReasons: cancellationReasons || null,
    };

    // Hold limit refusals also carry code and retryAt at the top of the body.
    const retryFields = error?.data?.retryAt ? { code: error.data.code, retryAt: error.data.retryAt } : null;

    return sendResponse(
      Number(error?.code) || statusCode || 400,
      error?.data || null,
      message,
      safeError,
      context,
      retryFields
    );
  }
};
