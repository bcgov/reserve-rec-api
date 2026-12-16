// Verify booking QR code - GET /verify/:bookingId/:hash (Admin only)

const { logger, sendResponse, getRequestClaimsFromEvent, Exception, writeAuditLog, requireAdminEntry, checkFacilityScope, handleCORS, calculatePartySize, VALIDATION_PATTERNS } = require("/opt/base");
const { validateHash } = require("../../../../lib/handlers/emailDispatch/qrCodeHelper");
const { getBookingByBookingId } = require("../../bookings/methods");
const { batchWriteData, AUDIT_TABLE_NAME, marshall } = require("/opt/dynamodb");

/**
 * Send invalid QR code response
 * @param {Object} context - Lambda context
 * @param {number} code - 403 for facility-scoped callers, so an out-of-scope booking looks the same as a bad code
 * @returns {Object} Response object
 */
function sendInvalidQRResponse(context, code = 400) {
  return sendResponse(code, {
    valid: false,
    reason: "Invalid or expired QR code"
  }, "Invalid QR code", null, context);
}

exports.handler = async (event, context) => {
  const timestamp = new Date().toISOString();
  const bookingId = event.pathParameters?.bookingId;
  const hash = event.pathParameters?.hash;
  let claims = null;
  
  // Log request metadata only (not full event)
  logger.info("Verify Booking GET (Admin):", {
    method: event.httpMethod,
    hasBookingId: !!bookingId,
    hasHash: !!hash,
    timestamp
  });

  // Handle CORS preflight
  const corsResponse = handleCORS(event, context);
  if (corsResponse) return corsResponse;

  try {
    // Validate admin authorization
    try {
      claims = requireAdminEntry(event, 'parkStaff');
    } catch (authError) {
      // Log unauthorized attempt to audit table
      const sourceIp = event.requestContext?.identity?.sourceIp || 'unknown';
      const userAgent = event.requestContext?.identity?.userAgent || 'unknown';
      
      logger.warn('Unauthorized QR verification attempt', { 
        bookingId, 
        sourceIp,
        userAgent,
        error: authError.message 
      });
      
      // Write unauthorized attempt to audit log
      await writeAuditLog(
        'UNAUTHORIZED', 
        bookingId || 'unknown', 
        'QR_VERIFY_UNAUTHORIZED', 
        {
          sourceIp,
          userAgent,
          hasToken: !!(event.requestContext?.authorizer?.claims || getRequestClaimsFromEvent(event)),
          reason: authError.message,
          timestamp
        },
        marshall,
        batchWriteData,
        AUDIT_TABLE_NAME
      );
      
      // TODO: Flag repeated unauthorized attempts from same IP to AWS WAF for blocking
      // Consider implementing rate limiting:
      // - Track failed attempts by IP in DynamoDB/ElastiCache
      // - After N failures in X minutes, add IP to WAF IP set
      // - Implement exponential backoff or CAPTCHA challenge
      // - Alert security team for suspicious patterns
      
      throw authError;
    }

    // Park Staff and Park Operator get one 403 for every refusal; others keep today's 400.
    const invalidCode = claims.facilities ? 403 : 400;

    if (!bookingId || !hash) {
      await writeAuditLog(claims.sub, bookingId || 'unknown', 'QR_VERIFY_FAILED', {
        reason: 'Missing parameters',
        timestamp
      }, marshall, batchWriteData, AUDIT_TABLE_NAME);
      throw new Exception("Missing required parameters: bookingId and hash", { code: 400 });
    }

    // Validate bookingId format (UUID format)
    if (!VALIDATION_PATTERNS.BOOKING_ID.test(bookingId)) {
      logger.warn("Invalid bookingId format", { bookingIdLength: bookingId.length });
      await writeAuditLog(claims.sub, bookingId, 'QR_VERIFY_FAILED', {
        reason: 'Invalid bookingId format',
        timestamp
      }, marshall, batchWriteData, AUDIT_TABLE_NAME);
      return sendInvalidQRResponse(context, invalidCode);
    }

    // Validate hash format (16 hexadecimal characters)
    if (!VALIDATION_PATTERNS.QR_HASH.test(hash)) {
      logger.warn("Invalid hash format", { hashLength: hash.length });
      await writeAuditLog(claims.sub, bookingId, 'QR_VERIFY_FAILED', {
        reason: 'Invalid hash format',
        timestamp
      }, marshall, batchWriteData, AUDIT_TABLE_NAME);
      return sendInvalidQRResponse(context, invalidCode);
    }

    logger.info("Verifying QR code", { bookingId, userId: claims.sub });

    // Fetch the booking from database FIRST (before hash validation)
    // This prevents timing attacks that could reveal if a bookingId exists
    let booking;
    try {
      booking = await getBookingByBookingId(bookingId, null, true); // fetch with access points
    } catch (error) {
      // Return same generic error as invalid hash to prevent enumeration
      logger.warn("Booking not found for QR verification", { bookingId });
      await writeAuditLog(claims.sub, bookingId, 'QR_VERIFY_FAILED', {
        reason: 'Booking not found',
        timestamp
      }, marshall, batchWriteData, AUDIT_TABLE_NAME);
      return sendInvalidQRResponse(context, invalidCode);
    }

    if (booking?.schema !== 'booking') {
      // Return same generic error as invalid hash to prevent enumeration
      logger.warn("Booking not found (null result)", { bookingId });
      await writeAuditLog(claims.sub, bookingId, 'QR_VERIFY_FAILED', {
        reason: 'Booking not found (null)',
        timestamp
      }, marshall, batchWriteData, AUDIT_TABLE_NAME);
      return sendInvalidQRResponse(context, invalidCode);
    }

    // Validate the hash (after confirming booking exists)
    logger.info("About to validate hash", { bookingId, hash, secretKeyLength: process.env.QR_SECRET_KEY?.length });
    const isValidHash = validateHash(bookingId, hash);
    logger.info("Hash validation complete", { bookingId, hash, isValidHash });

    if (!isValidHash) {
      logger.warn("Invalid QR code hash", { bookingId, verifiedBy: claims.sub });
      await writeAuditLog(claims.sub, bookingId, 'QR_VERIFY_FAILED', {
        reason: 'Invalid hash',
        status: booking.status,
        timestamp
      }, marshall, batchWriteData, AUDIT_TABLE_NAME);
      return sendInvalidQRResponse(context, invalidCode);
    }

    logger.info("QR code hash validated successfully", { bookingId, verifiedBy: claims.sub });

    try {
      checkFacilityScope(event, 'parkStaff', booking.facilityKeys, booking.collectionId);
    } catch (scopeError) {
      logger.warn("QR verification out of scope", { bookingId, verifiedBy: claims.sub });
      await writeAuditLog(claims.sub, bookingId, 'QR_VERIFY_FAILED', {
        reason: 'Out of scope',
        detail: scopeError.message,
        timestamp
      }, marshall, batchWriteData, AUDIT_TABLE_NAME);
      return sendInvalidQRResponse(context, 403);
    }

    // Calculate party size using utility function
    const partySize = calculatePartySize(booking.partyInformation);

    // Write successful verification to audit log
    await writeAuditLog(claims.sub, bookingId, 'QR_VERIFY_SUCCESS', {
      status: booking.status,
      partySize,
      collectionId: booking.collectionId,
      activityType: booking.activityType,
      startDate: booking.startDate,
      endDate: booking.endDate,
      timestamp
    }, marshall, batchWriteData, AUDIT_TABLE_NAME);

    logger.info("QR code verification completed", {
      bookingId,
      status: booking.status,
      verifiedBy: claims.sub,
      verifiedAt: timestamp
    });

    // Return MINIMAL booking details (prevent excessive PII disclosure)
    // Only include information necessary for park staff to verify the reservation
    const response = {
      // Core verification info only
      bookingId: booking?.bookingId,
      displayName: booking?.displayName,
      status: booking.status,
      bookingCompletionTime: booking?.bookingCompletionTime || booking?.bookedAt,
      
      // Dates (needed to verify reservation period)
      startDate: booking?.startDate,
      endDate: booking?.endDate,
      
      // Guest contact info
      firstName: booking?.firstName || booking?.namedOccupant?.firstName,
      lastName: booking?.lastName || booking?.namedOccupant?.lastName,
      email: booking?.email || booking?.namedOccupant?.contactInfo?.email,

      // Checked-in time (if it exists)
      checkedInTime: booking?.checkedInTime,

      // checkOutTime needed to calculate statuses (Active, Expired, etc.)
      reservationContext: {
        checkInTime: booking?.reservationContext?.checkInTime,
        checkOutTime: booking?.reservationContext?.checkOutTime
      },

      // Party size only (not detailed age breakdown)
      partySize: partySize,
      invQuantity: booking?.invQuantity,
      partyInformation: booking?.partyInformation,
      
      // Location info (needed to verify correct park/activity)
      collectionId: booking?.collectionId,
      activityType: booking?.activityType,
      activitySubType: booking?.activitySubType,
      facilityDisplayName: booking?.facilityDisplayName,
      geozoneDisplayName: booking?.geozoneDisplayName,
      
      // Access points (if available, for trail/backcountry permits)
      entryPoint: booking?.entryPoint ? {
        text: booking.entryPoint.text,
        category: booking.entryPoint.category
      } : undefined,
      exitPoint: booking?.exitPoint ? {
        text: booking.exitPoint.text,
        category: booking.exitPoint.category
      } : undefined,
      location: booking?.location,
      
      // Vehicle info (if available, for parking passes)
      vehicleInformation: booking?.vehicleInformation,
      
      // DO NOT include: 
      // - namedOccupant (contains phone, address)
      // - feeInformation (payment details not needed for verification)
      // - sessionId, sessionExpiry (internal session state)
      // - globalId, activityId (internal IDs)
      // - equipmentInformation (not needed for basic verification)
      // - bookedAt (not needed for verification)
    };

    return sendResponse(200, response, "Success", null, context);

  } catch (error) {
    logger.error("Error in Verify Booking GET:", error);
    return sendResponse(
      Number(error?.code) || 500,
      error?.data || null,
      error?.msg || "Error verifying booking",
      error?.error || error,
      context
    );
  }
};
