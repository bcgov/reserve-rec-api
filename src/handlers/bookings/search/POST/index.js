// Import necessary libraries and modules
const {
  OSQuery,
  OPENSEARCH_TRANSACTIONAL_DATA_INDEX_NAME,
  nonKeyableTerms,
  escapeOpenSearchQuery,
} = require("/opt/opensearch");
const {
  requestIdentity,
  sendResponse,
  logger,
  handleCORS,
  requireAdminEntry,
  meetsTier,
  calculatePartySize,
  Exception,
} = require("/opt/base");

// Fields a non-superadmin's free text may match: only what the pruned response shows them,
// so a search can't find a booking by its phone number or address.
const SHOWN_TEXT_FIELDS = [
  'bookingId', 'displayName', 'namedOccupant.firstName', 'namedOccupant.lastName',
  'namedOccupant.contactInfo.email', 'facilityDisplayName', 'geozoneDisplayName',
  'entryPoint.text', 'exitPoint.text', 'vehicleInformation.licensePlate',
];
// Sorting by a hidden field would leak its order, so non-superadmins sort by these only.
const SORT_FIELDS = ['startDate', 'endDate', 'bookedAt', 'status', 'namedOccupant.lastName.keyword'];
// Lambda function entry point
exports.handler = async function (event, context) {
  logger.debug("Search:", requestIdentity(event));

  // Handle CORS preflight
  const corsResponse = handleCORS(event, context);
  if (corsResponse) return corsResponse;

  try {
    const authContext = requireAdminEntry(event, "parkStaff");
    const isSuperAdmin = authContext?.permissions?.superadmin === "superadmin";

    const body = JSON.parse(event?.body) || {};
    const userQuery = body?.text;

    // Use a dedicated filter object for precise field matching
    // and a text string for the general fuzzy search.
    // A userId list asks "which of these customers hold a booking", so collapse the
    // results to one hit per customer - otherwise a customer with several bookings
    // eats the page and pushes another customer's only booking out of the results.
    const userIds = Array.isArray(body?.userIds) ? body.userIds : null;

    // An empty list asks about nobody. Without this it would still collapse, but with
    // no userId filter, and return one booking for every customer in the index.
    if (userIds && userIds.length === 0) {
      return sendResponse(200, { total: { value: 0 }, hits: [] }, "Success", null, context);
    }

    if (!isSuperAdmin && body?.sortField && !SORT_FIELDS.includes(body.sortField)) {
      throw new Exception(`Cannot sort by ${body.sortField}`, { code: 400 });
    }

    const searchOptions = {
      from: body?.from || 0,
      size: body?.size || 5, // Match frontend default
      sortField: body?.sortField || 'startDate',
      sortOrder: body?.sortOrder || 'desc',
      // distinctCustomers: one hit per customer. Scope is in the query, so only customers
      // with an in-scope booking appear. ponytail: total still counts bookings, not customers.
      collapseField: (userIds || body?.distinctCustomers === true) ? 'userId.keyword' : null
    };

    // Construct the search query
    let query = new OSQuery(OPENSEARCH_TRANSACTIONAL_DATA_INDEX_NAME, searchOptions);

    if (userQuery) {
      // Typed * ? \ are literal characters, not wildcards
      const pattern = `*${userQuery.replace(/[\\*?]/g, '\\$&')}*`;
      const email = 'namedOccupant.contactInfo.email.keyword';
      // An email is matched exactly or as a substring. Matching it across all fields splits it
      // at '@' and returns every booking on the same email domain.
      const emailShould = [
        { term: { [email]: { value: userQuery, case_insensitive: true, boost: 10 } } },
        { wildcard: { [email]: { value: pattern, case_insensitive: true } } },
      ];
      // The confirmation code is the bookingId; staff type the start of it. bookingId is
      // keyword in some indexes and text + keyword in others, so prefix both.
      const codePrefix = (field) => ({ prefix: { [field]: { value: userQuery, case_insensitive: true, boost: 10 } } });
      query.query.bool = query.query.bool || {};
      query.query.bool.must = query.query.bool.must || [];
      query.query.bool.must.push({
        bool: {
          minimum_should_match: 1,
          should: userQuery.includes('@') ? emailShould : [
            codePrefix('bookingId'),
            codePrefix('bookingId.keyword'),
            // Every typed term must match, in any field, so "first last" doesn't match everyone named "first"
            { query_string: {
              query: escapeOpenSearchQuery(userQuery), default_operator: 'AND', type: 'cross_fields',
              ...(!isSuperAdmin && { fields: SHOWN_TEXT_FIELDS, lenient: true }),
            } },
            { wildcard: { 'namedOccupant.firstName.keyword': { value: pattern, case_insensitive: true } } },
            { wildcard: { 'namedOccupant.lastName.keyword': { value: pattern, case_insensitive: true } } },
          ],
        },
      });
    }

    // Structured filtering to apply exact matches for specific attributes
    const filters = {};

    if (body.email) {
      filters['namedOccupant.contactInfo.email.keyword'] = body.email;
    }

    // userId is dynamically mapped (text + keyword), so the exact match goes through
    // the keyword subfield. Terms rules take the values as a comma separated string.
    if (userIds?.length) {
      filters['userId.keyword'] = userIds.join(',');
    }

    // Scope goes in the query, so paging and total only count bookings the caller may see.
    // Park Staff and Park Operator: their facilities (none → nothing). A record without a
    // role: its limited-or-higher collections. Added as raw terms clauses rather than through
    // filters: the terms helper lowercases values, and these keyword fields are case-sensitive.
    if (!isSuperAdmin) {
      const permissions = authContext?.permissions || {};
      const scope = authContext.role
        ? (authContext.facilities?.length ? { terms: { facilityKeys: authContext.facilities } } : { match_none: {} })
        : { terms: { collectionId: Object.keys(permissions).filter((id) => meetsTier(permissions[id], 'limited')) } };
      query.query.bool = query.query.bool || {};
      query.query.bool.filter = query.query.bool.filter || [];
      query.query.bool.filter.push(scope);
    }

    // Calculate epoch timestamps in milliseconds
    const now = Date.now();
    // Fallback bounds for open-ended queries
    const past = 0; // 1970-01-01
    const future = 4102444799000; // Way into the future (2099-12-31)

    if (body.checkinStatus) {
      const status = body.checkinStatus.toLowerCase();

      if (status === 'reserved') {
        // checkInTime > now
        query.addRangeQueryRule('reservationContext.checkInTime', now, future, false, true);
        filters['status'] = 'confirmed';
      } 
      else if (status === 'active') {
        // checkInTime <= now AND checkOutTime >= now
        query.addRangeQueryRule('reservationContext.checkInTime', past, now, true, true);
        query.addRangeQueryRule('reservationContext.checkOutTime', now, future, true, true);
        filters['status'] = 'confirmed';
      } 
      else if (status === 'expired') {
        // checkOutTime < now
        query.addRangeQueryRule('reservationContext.checkOutTime', past, now, true, false);
        filters['status'] = 'confirmed';
      } 
      else if (status === 'cancelled') {
        filters['status'] = 'cancelled';
      }
      else if (status === 'current') {
        // Reserved or active - anything the customer can still turn up and use.
        // checkOutTime >= now
        query.addRangeQueryRule('reservationContext.checkOutTime', now, future, true, true);
        filters['status'] = 'confirmed';
      }
    }

    if (Object.keys(filters).length > 0) {
      query.addFilterTermsRule(filters);
    }

    // Date range filtering (User's manual date filters)
    if (body.startDate || body.endDate) {
      query.addRangeQueryRule(
        'startDate', 
        body.startDate || '1970-01-01', 
        body.endDate || '2099-12-31'
      );
    }

    // Send the query to the OpenSearch cluster
    let response = await query.search();
    logger.debug("Request:", query.request); // Log the request (available after sending)
    logger.debug("Response:", response); // Log the response

    if (response && isSuperAdmin) {
      response.body.hits.hits = response.body.hits.hits.map((hit) => {
        return hit._source
      });
    } else if (response && !isSuperAdmin) {
      // We also want to remove unneeded data attributes from the item (phone, address)
      // and restructure the response accordingly
      response.body.hits.hits = response.body.hits.hits.map((hit) => {
        const booking = hit._source;
        
        // Calculate party size
        const partySize = calculatePartySize(booking.partyInformation);

        return {
          // Core verification info only
          bookingId: booking?.bookingId,
          userId: booking?.userId,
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
        }
      });
    }

    // Send a success response
    return sendResponse(200, response.body.hits, "Success", null, context);
  } catch (err) {
    logger.error("Error in Bookings Admin Search POST:", err);
    return sendResponse(
      Number(err?.code) || 400,
      err?.data || null,
      err?.msg || "Error",
      err?.error || err,
      context,
    );
  }
};
