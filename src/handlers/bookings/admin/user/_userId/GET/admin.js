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
const { getBookingsByUserId, getGeoZoneForBooking } = require("../../../../methods");

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
// DynamoDB's Limit counts rows before the scope filter, and the userId index also holds
// bookingDate and hold rows, so read in fixed pages and collect up to `limit` bookings.
const READ_SIZE = 100;
// ponytail: at most 1000 rows per request; a facility GSI removes the cap if needed.
const MAX_READS = 10;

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

// The page token is encrypted (AES-256-GCM): the DynamoDB key it carries can name a row
// outside the caller's scope, so it must not be readable, and GCM also makes it tamper-proof.
// The json binds it to this customer and this caller, so it can't be replayed elsewhere.
// The key is derived from QR_SECRET_KEY, so tokens and QR codes never share a key.
function tokenKey() {
  const secret = process.env.QR_SECRET_KEY;
  if (!secret) throw new Exception("Page token key is not configured", { code: 500 });
  return crypto.createHmac("sha256", secret).update("customer-page-token").digest();
}

function issueToken(startKey, userId, sub) {
  if (!startKey) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", tokenKey(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify({ k: startKey, u: userId, s: sub })), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

function parseLastEvaluatedKey(rawToken, userId, sub) {
  if (!rawToken) return null;
  const invalid = () => new Exception("lastEvaluatedKey is not a valid page token", { code: 400 });
  let token = rawToken;
  // The admin app JSON-encodes whatever it got back, so a token can arrive quoted
  if (token.startsWith('"')) {
    try { token = JSON.parse(token); } catch { throw invalid(); }
  }
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]+$/.test(token)) throw invalid();
  const key = tokenKey();
  const bytes = Buffer.from(token, "base64url");
  if (bytes.length <= 28) throw invalid();
  let parsed;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    parsed = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString());
  } catch {
    throw invalid();
  }
  if (parsed?.u !== userId || parsed?.s !== sub || !parsed?.k) throw invalid();
  return parsed.k;
}

// Where a read resumes after this booking: the table key plus the userId index key
const startKeyAfter = (booking) => ({ pk: { S: booking.pk }, sk: { S: booking.sk }, userId: { S: booking.userId } });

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

    const startDate = params?.startDate || null;
    const endDate = params?.endDate || null;
    const limit = parseLimit(params?.limit);
    const firstKey = parseLastEvaluatedKey(params?.lastEvaluatedKey, userId, authContext.sub);

    // Read in fixed pages until `limit` in-scope bookings are collected, the customer runs
    // out, or MAX_READS is hit. Scope is filtered here, after DynamoDB's Limit.
    const bookingItems = [];
    let readKey = firstKey;
    let nextKey = null;
    for (let read = 0; read < MAX_READS; read++) {
      const page = await getBookingsByUserId(userId, {
        startDate,
        endDate,
        limit: READ_SIZE,
        lastEvaluatedKey: readKey,
        // Newest booking first, so page one is the part of the history staff care about.
        scanIndexForward: false,
        // Geozones are looked up below, for the returned bookings only.
        skipGeozones: true,
      });
      const items = page?.items || [];
      readKey = page?.lastEvaluatedKey || null;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        // The query already filters on schema; repeated here so a regression in the
        // FilterExpression cannot surface bookingDate children as half-empty cards.
        if (item?.schema !== "booking" || !inScope(event, item)) continue;
        bookingItems.push(item);
        if (bookingItems.length === limit) {
          // Resume after the last booking returned, never from a row the caller can't see
          const moreToRead = i < items.length - 1 || !!readKey;
          nextKey = moreToRead ? startKeyAfter(item) : null;
          break;
        }
      }
      if (bookingItems.length === limit || !readKey) break;
      // Out of reads with rows left: resume where the reads stopped (the token is encrypted)
      if (read === MAX_READS - 1) nextKey = readKey;
    }

    // A scoped caller with nothing in scope on the first, unfiltered page gets the same 404
    // as for a customer who doesn't exist, so they can't learn the customer has bookings
    // elsewhere. A date filter that matches nothing is just an empty list. ponytail: a
    // customer with over MAX_READS pages of other facilities' rows before the caller's
    // bookings also gets 404 here; answering 200 + hasMore instead would reveal they exist.
    if (!isSuperAdmin && !firstKey && !startDate && !endDate && bookingItems.length === 0) {
      throw new Exception("Customer not found", { code: 404 });
    }

    const enriched = await getGeoZoneForBooking({ items: bookingItems });

    return sendResponse(
      200,
      {
        items: (enriched?.items || bookingItems).map(projectBooking),
        lastEvaluatedKey: issueToken(nextKey, userId, authContext.sub),
        hasMore: !!nextKey,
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
