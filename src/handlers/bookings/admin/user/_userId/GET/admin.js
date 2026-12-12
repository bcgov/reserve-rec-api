// Get every booking belonging to a single customer - GET /bookings/admin/user/{userId}
// Backs the "Current bookings" / "Past bookings" sections of the admin customer detail view.
//
// Why this reads the userId GSI directly instead of going through POST /bookings/search:
// the search endpoint has no userId filter (it matches on free text and collection/activity
// facets), it reads OpenSearch, which lags the transactional table by an indexing hop, and a
// customer profile needs the exact, complete set of that customer's bookings rather than a
// relevance-ranked approximation. The GSI is keyed on userId, so this is a single query.

const crypto = require("crypto");
const {
  requestIdentity,
  Exception,
  logger,
  sendResponse,
  handleCORS,
  requireAdminEntry,
  checkFacilityScope,
} = require("/opt/base");
const { getBookingsByUserId } = require("../../../../methods");

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
// Reads per request when pages hold nothing in the caller's scope.
const MAX_READS = 5;

// Whitelist, not blacklist: a stored booking document also carries fee context, occupant
// contact details and internal policy snapshots. The customer detail cards need none of
// those, and a whitelist means attributes added to the schema later cannot leak by default.
const BOOKING_RESPONSE_FIELDS = [
  "pk",
  "sk",
  "bookingId",
  "displayName",
  "startDate",
  "endDate",
  "status",
  "reservationContext",
  "partyContext",
  "facilityDisplayName",
  "geozoneDisplayName",
  "bookingCompletionTime",
  "bookedAt",
  "quantity",
];

function projectBooking(booking) {
  const projected = {};
  for (const field of BOOKING_RESPONSE_FIELDS) {
    if (booking?.[field] !== undefined) {
      projected[field] = booking[field];
    }
  }
  return projected;
}

function parseLimit(rawLimit) {
  if (!rawLimit) return DEFAULT_LIMIT;
  const limit = parseInt(rawLimit, 10);
  if (isNaN(limit) || limit < 1) {
    throw new Exception("limit must be a positive integer", { code: 400 });
  }
  return Math.min(limit, MAX_LIMIT);
}

// The page token is opaque: base64url(json) + "." + HMAC. The raw DynamoDB key would show a
// booking's pk/sk and could be hand-edited; the json also binds the token to this customer
// and this caller, so it can't be replayed elsewhere. QR_SECRET_KEY is reused as the key.
function sign(payload) {
  const key = process.env.QR_SECRET_KEY;
  if (!key) throw new Exception("Page token key is not configured", { code: 500 });
  return crypto.createHmac("sha256", key).update(payload).digest("base64url");
}

function issueToken(lastEvaluatedKey, userId, sub) {
  if (!lastEvaluatedKey) return null;
  const payload = Buffer.from(JSON.stringify({ k: lastEvaluatedKey, u: userId, s: sub })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

function parseLastEvaluatedKey(rawToken, userId, sub) {
  if (!rawToken) return null;
  const invalid = () => new Exception("lastEvaluatedKey is not a valid page token", { code: 400 });
  let token = rawToken;
  // The admin app JSON-encodes whatever it got back, so a token can arrive quoted
  if (token.startsWith('"')) {
    try { token = JSON.parse(token); } catch { throw invalid(); }
  }
  const [payload, signature, extra] = typeof token === "string" ? token.split(".") : [];
  if (!payload || !signature || extra !== undefined) throw invalid();
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) throw invalid();
  let parsed;
  try { parsed = JSON.parse(Buffer.from(payload, "base64url").toString()); } catch { throw invalid(); }
  if (parsed?.u !== userId || parsed?.s !== sub || !parsed?.k) throw invalid();
  return parsed.k;
}

// A booking the caller may see: Superadmin and HQ Admin see all, Park Staff and Park Operator
// their facilities, a record without a role its limited-or-higher collections.
function inScope(event, booking) {
  try {
    checkFacilityScope(event, "parkStaff", booking?.facilityKeys, booking?.collectionId);
    return true;
  } catch (error) {
    if (Number(error?.code) === 403) return false;
    throw error;
  }
}

exports.handler = async (event, context) => {
  logger.info("Bookings Admin User GET:", requestIdentity(event));

  // Handle CORS preflight
  const corsResponse = handleCORS(event, context);
  if (corsResponse) return corsResponse;

  try {
    // Re-check in the handler rather than trusting the authorizer alone — this endpoint
    // exposes an arbitrary customer's bookings by their Cognito sub. Each booking is then
    // scoped to the caller below.
    const authContext = requireAdminEntry(event, "parkStaff");
    const isSuperAdmin = authContext?.permissions?.superadmin === "superadmin";

    const userId = event?.pathParameters?.userId;
    if (!userId) {
      throw new Exception("userId is required", { code: 400 });
    }

    const params = event?.queryStringParameters || {};

    const filters = {
      startDate: params?.startDate || null,
      endDate: params?.endDate || null,
      limit: parseLimit(params?.limit),
      lastEvaluatedKey: parseLastEvaluatedKey(params?.lastEvaluatedKey, userId, authContext.sub),
      // Newest booking first, so page one is the part of the history staff care about.
      scanIndexForward: false,
    };

    // Scope is filtered after DynamoDB's Limit, so a page can hold nothing the caller may see
    // while older bookings are theirs. Keep reading until something is in scope or the
    // customer runs out. ponytail: capped at MAX_READS; a facility GSI removes the cap if needed.
    let bookings;
    let bookingItems = [];
    let startKey = filters.lastEvaluatedKey;
    for (let read = 0; read < MAX_READS; read++) {
      bookings = await getBookingsByUserId(userId, { ...filters, lastEvaluatedKey: startKey });
      // The query already filters on schema; repeated here so a regression in the
      // FilterExpression cannot surface bookingDate children as half-empty cards.
      bookingItems = (bookings?.items || []).filter(
        (item) => item?.schema === "booking" && inScope(event, item)
      );
      startKey = bookings?.lastEvaluatedKey;
      if (isSuperAdmin || bookingItems.length > 0 || !startKey) break;
    }

    // A scoped caller with nothing in scope on the first page gets the same 404 as for a
    // customer who doesn't exist, so they can't learn the customer has bookings elsewhere.
    if (!isSuperAdmin && !filters.lastEvaluatedKey && bookingItems.length === 0) {
      throw new Exception("Customer not found", { code: 404 });
    }

    return sendResponse(
      200,
      {
        items: bookingItems.map(projectBooking),
        lastEvaluatedKey: issueToken(bookings?.lastEvaluatedKey, userId, authContext.sub),
        hasMore: !!bookings?.lastEvaluatedKey,
      },
      "Success",
      null,
      context
    );
  } catch (error) {
    logger.error("Error in Bookings Admin User GET:", error);
    return sendResponse(
      Number(error?.code) || 400,
      error?.data || null,
      error?.msg || "Error",
      error?.error || error,
      context
    );
  }
};
