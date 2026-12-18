"use strict";

process.env.QR_SECRET_KEY = "test-secret-key-for-unit-tests-only";

// Only the noisy/awkward parts of the base layer are stubbed. checkAuthContext and
// Exception are the real implementations, so the auth cases below exercise the actual
// permission-tier logic rather than a mock's return value.
jest.mock("/opt/base", () => {
  const actual = jest.requireActual("/opt/base");
  return {
    ...actual,
    logger: {
      info: jest.fn(),
      debug: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    },
    sendResponse: jest.fn((status, data, message, error, context) => ({
      status,
      data,
      message,
      error,
      context,
    })),
  };
});

jest.mock("../../../../../methods", () => ({
  getBookingsByUserId: jest.fn(),
  getGeoZoneForBooking: jest.fn(async (result) => result),
}));

const { handler } = require("../admin");
const { getBookingsByUserId, getGeoZoneForBooking } = require("../../../../../methods");

const MOCK_USER_ID = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
const COLLECTION_ID = "bcparks_0001";
const RUBBLE = `${COLLECTION_ID}::dayuse::rubbleCreek`;
const JOFFRE = "bcparks_0363::dayuse::joffreLakes";
const PARK_STAFF = { role: "parkStaff", facilities: [RUBBLE], permissions: {} };
const HQ_ADMIN = { role: "hqAdmin", facilities: null, permissions: { superadmin: "superadmin" } };

const MOCK_BOOKING = {
  pk: `booking::${MOCK_USER_ID}`,
  sk: "2026-07-01::abc123",
  schema: "booking",
  bookingId: "abc123",
  userId: MOCK_USER_ID,
  collectionId: COLLECTION_ID,
  facilityKeys: [RUBBLE],
  displayName: "Joffre Lakes, Day-use pass",
  status: "confirmed",
  startDate: "2026-07-01",
  endDate: "2026-07-01",
  quantity: 1,
  facilityDisplayName: "Joffre Lakes",
  geozoneDisplayName: "Sea to Sky",
  bookingCompletionTime: 1751328000000,
  partyContext: { adult: 2 },
  reservationContext: {
    checkInTime: "2026-07-01T14:00:00.000Z",
    checkOutTime: "2026-07-02T02:00:00.000Z",
  },
  // Attributes the customer detail cards must never receive
  feeContext: { total: 20 },
  namedOccupant: {
    firstName: "Jane",
    contactInfo: { email: "jane@example.com", mobilePhone: "2505550100" },
  },
  reservationPolicySnapshot: { some: "policy" },
};

const MOCK_BOOKING_DATE = {
  pk: `booking::${MOCK_USER_ID}`,
  sk: "2026-07-01::abc123::2026-07-01",
  schema: "bookingDate",
  bookingId: "abc123",
  userId: MOCK_USER_ID,
  startDate: "2026-07-01",
  quantity: 1,
};

const SUPERADMIN_PERMISSIONS = { superadmin: "superadmin" };
const STAFF_PERMISSIONS = { [COLLECTION_ID]: "staff" };
const LIMITED_PERMISSIONS = { [COLLECTION_ID]: "limited" };

function makeEvent({
  pathParameters = { userId: MOCK_USER_ID },
  queryStringParameters = null,
  permissions = SUPERADMIN_PERMISSIONS,
  // The authorizer sends role "superadmin" for the SuperAdmin group, and never the
  // superadmin permission on a record without a role.
  role = permissions === SUPERADMIN_PERMISSIONS ? "superadmin" : null,
  facilities = null,
  sub = "admin-1",
} = {}) {
  return {
    httpMethod: "GET",
    pathParameters,
    queryStringParameters,
    requestContext: {
      authorizer: {
        principalId: sub,
        permissions: JSON.stringify(permissions),
        ...(role && { role }),
        ...(facilities && { facilities: JSON.stringify(facilities) }),
      },
    },
  };
}

// The DynamoDB key of a booking, as a read resumes from it
const keyOf = (b) => ({ pk: { S: b.pk }, sk: { S: b.sk }, userId: { S: b.userId } });

// A first page of one booking, as the API issued it to `caller`. The read itself ended on
// `readKey`; the token resumes after MOCK_BOOKING, the last booking returned.
async function issuedToken(caller = {}, readKey = { pk: { S: "booking::next" }, sk: { S: "2026-06-01::n" } }) {
  getBookingsByUserId.mockResolvedValueOnce({ items: [MOCK_BOOKING], lastEvaluatedKey: readKey });
  const res = await handler(makeEvent({ ...caller, queryStringParameters: { limit: "1" } }), {});
  getBookingsByUserId.mockClear();
  return res.data.lastEvaluatedKey;
}

describe("Bookings Admin User GET handler", () => {
  const context = {};

  beforeEach(() => {
    jest.clearAllMocks();
    getBookingsByUserId.mockResolvedValue({ items: [MOCK_BOOKING] });
  });

  describe("authorization", () => {
    it("lets a record without a role in with the limited tier (Park Staff's legacy tier)", async () => {
      const res = await handler(
        makeEvent({ permissions: LIMITED_PERMISSIONS }),
        context
      );

      expect(res.status).toBe(200);
      expect(getBookingsByUserId).toHaveBeenCalled();
    });

    it("lets Park Staff and Park Operator in", async () => {
      expect((await handler(makeEvent(PARK_STAFF), context)).status).toBe(200);
      expect((await handler(makeEvent({ ...PARK_STAFF, role: "parkOperator" }), context)).status).toBe(200);
    });

    it("rejects a caller with no permissions at all", async () => {
      const res = await handler(makeEvent({ permissions: {} }), context);

      expect(res.status).toBe(403);
      expect(getBookingsByUserId).not.toHaveBeenCalled();
    });

    it("allows a caller holding staff in at least one collection", async () => {
      const res = await handler(
        makeEvent({ permissions: STAFF_PERMISSIONS }),
        context
      );

      expect(res.status).toBe(200);
      expect(getBookingsByUserId).toHaveBeenCalled();
    });

    it("allows a superadmin", async () => {
      const res = await handler(
        makeEvent({ permissions: SUPERADMIN_PERMISSIONS }),
        context
      );

      expect(res.status).toBe(200);
      expect(getBookingsByUserId).toHaveBeenCalled();
    });
  });

  it("returns 400 when userId is missing", async () => {
    const res = await handler(makeEvent({ pathParameters: {} }), context);

    expect(res.status).toBe(400);
    expect(getBookingsByUserId).not.toHaveBeenCalled();
  });

  it("returns only the whitelisted booking fields", async () => {
    const res = await handler(makeEvent(), context);

    expect(res.status).toBe(200);
    expect(res.data.items).toHaveLength(1);
    expect(res.data.items[0]).toEqual({
      pk: MOCK_BOOKING.pk,
      sk: MOCK_BOOKING.sk,
      bookingId: "abc123",
      displayName: "Joffre Lakes, Day-use pass",
      status: "confirmed",
      startDate: "2026-07-01",
      endDate: "2026-07-01",
      quantity: 1,
      facilityDisplayName: "Joffre Lakes",
      geozoneDisplayName: "Sea to Sky",
      bookingCompletionTime: 1751328000000,
      partyContext: { adult: 2 },
      reservationContext: MOCK_BOOKING.reservationContext,
    });
  });

  it("does not leak fee, occupant contact or policy attributes", async () => {
    const res = await handler(makeEvent(), context);

    const booking = res.data.items[0];
    expect(booking.feeContext).toBeUndefined();
    expect(booking.namedOccupant).toBeUndefined();
    expect(booking.reservationPolicySnapshot).toBeUndefined();
    expect(booking.userId).toBeUndefined();
    expect(JSON.stringify(booking)).not.toContain("jane@example.com");
  });

  it("excludes bookingDate rows that share the userId index", async () => {
    getBookingsByUserId.mockResolvedValue({
      items: [MOCK_BOOKING, MOCK_BOOKING_DATE],
    });

    const res = await handler(makeEvent(), context);

    expect(res.data.items).toHaveLength(1);
    expect(res.data.items[0].sk).toBe(MOCK_BOOKING.sk);
  });

  it("reads newest-first in fixed pages of 100, whatever the client's limit, without geozones", async () => {
    await handler(makeEvent({ queryStringParameters: { limit: "5" } }), context);

    expect(getBookingsByUserId).toHaveBeenCalledWith(MOCK_USER_ID, {
      startDate: null,
      endDate: null,
      limit: 100,
      lastEvaluatedKey: null,
      scanIndexForward: false,
      skipGeozones: true,
    });
  });

  it("passes date filters and pagination through to the query", async () => {
    const token = await issuedToken();
    await handler(
      makeEvent({
        queryStringParameters: {
          startDate: "2026-01-01",
          endDate: "2026-12-31",
          limit: "10",
          lastEvaluatedKey: token,
        },
      }),
      context
    );

    expect(getBookingsByUserId).toHaveBeenCalledWith(MOCK_USER_ID, {
      startDate: "2026-01-01",
      endDate: "2026-12-31",
      limit: 100,
      lastEvaluatedKey: keyOf(MOCK_BOOKING),
      scanIndexForward: false,
      skipGeozones: true,
    });
  });

  it("caps the limit at 100 bookings", async () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ ...MOCK_BOOKING, sk: `2026-07-01::b${i}`, bookingId: `b${i}` }));
    getBookingsByUserId.mockResolvedValue({ items: many });

    const res = await handler(makeEvent({ queryStringParameters: { limit: "5000" } }), context);

    expect(res.data.items).toHaveLength(100);
  });

  it("returns 400 for a non-numeric limit", async () => {
    const res = await handler(
      makeEvent({ queryStringParameters: { limit: "many" } }),
      context
    );

    expect(res.status).toBe(400);
    expect(res.message).toContain("limit");
    expect(getBookingsByUserId).not.toHaveBeenCalled();
  });

  it("returns 400 for a malformed lastEvaluatedKey", async () => {
    const res = await handler(
      makeEvent({ queryStringParameters: { lastEvaluatedKey: "{not json" } }),
      context
    );

    expect(res.status).toBe(400);
    expect(res.message).toContain("lastEvaluatedKey");
    expect(getBookingsByUserId).not.toHaveBeenCalled();
  });

  it("issues a page token when more bookings remain", async () => {
    getBookingsByUserId.mockResolvedValue({ items: [MOCK_BOOKING, { ...MOCK_BOOKING, sk: "2026-06-30::b2", bookingId: "b2" }] });

    const res = await handler(makeEvent({ queryStringParameters: { limit: "1" } }), context);

    expect(res.status).toBe(200);
    expect(res.data.items.map((b) => b.bookingId)).toEqual(["abc123"]);
    expect(res.data.hasMore).toBe(true);
    expect(typeof res.data.lastEvaluatedKey).toBe("string");
  });

  it("enriches only the bookings it returns with geozones", async () => {
    const joffre = { ...MOCK_BOOKING, sk: "2026-07-02::def456", bookingId: "def456", collectionId: "bcparks_0363", facilityKeys: [JOFFRE] };
    getBookingsByUserId.mockResolvedValue({ items: [joffre, MOCK_BOOKING] });

    await handler(makeEvent(PARK_STAFF), context);

    expect(getGeoZoneForBooking).toHaveBeenCalledTimes(1);
    expect(getGeoZoneForBooking.mock.calls[0][0].items.map((b) => b.bookingId)).toEqual(["abc123"]);
  });

  describe("facility scope", () => {
    const joffreBooking = { ...MOCK_BOOKING, sk: "2026-07-02::def456", bookingId: "def456", collectionId: "bcparks_0363", facilityKeys: [JOFFRE] };

    it("shows Park Staff only the bookings at their facilities", async () => {
      getBookingsByUserId.mockResolvedValue({ items: [MOCK_BOOKING, joffreBooking] });

      const res = await handler(makeEvent(PARK_STAFF), context);

      expect(res.status).toBe(200);
      expect(res.data.items.map((b) => b.bookingId)).toEqual(["abc123"]);
    });

    it("gives Park Staff a 404 on the first page when none of the customer's bookings are theirs", async () => {
      getBookingsByUserId.mockResolvedValue({ items: [joffreBooking] });

      const res = await handler(makeEvent(PARK_STAFF), context);

      expect(res.status).toBe(404);
      expect(JSON.stringify(res.data ?? null)).not.toContain("def456");
    });

    it("gives Park Staff a 404 for a customer with no bookings at all", async () => {
      getBookingsByUserId.mockResolvedValue({ items: [] });

      expect((await handler(makeEvent(PARK_STAFF), context)).status).toBe(404);
    });

    it("keeps reading when a page holds nothing in scope, so an older in-scope booking still shows", async () => {
      getBookingsByUserId
        .mockResolvedValueOnce({ items: [joffreBooking], lastEvaluatedKey: { pk: { S: "p" }, sk: { S: "1" } } })
        .mockResolvedValueOnce({ items: [joffreBooking], lastEvaluatedKey: { pk: { S: "p" }, sk: { S: "2" } } })
        .mockResolvedValueOnce({ items: [MOCK_BOOKING] });

      const res = await handler(makeEvent(PARK_STAFF), context);

      expect(res.status).toBe(200);
      expect(res.data.items.map((b) => b.bookingId)).toEqual(["abc123"]);
      expect(res.data.hasMore).toBe(false);
      expect(getBookingsByUserId).toHaveBeenNthCalledWith(3, MOCK_USER_ID, expect.objectContaining({ lastEvaluatedKey: { pk: { S: "p" }, sk: { S: "2" } } }));
    });

    it("keeps reading until it has `limit` in-scope bookings (#743 review: a small limit must not 404)", async () => {
      // Every read holds 2 out-of-scope rows and 1 in scope; limit 3 needs three reads.
      const page = (n) => ({
        items: [joffreBooking, { ...MOCK_BOOKING, sk: `2026-07-0${n}::x`, bookingId: `in${n}` }, joffreBooking],
        lastEvaluatedKey: { pk: { S: "p" }, sk: { S: String(n) } },
      });
      getBookingsByUserId.mockResolvedValueOnce(page(1)).mockResolvedValueOnce(page(2)).mockResolvedValueOnce(page(3));

      const res = await handler(makeEvent({ ...PARK_STAFF, queryStringParameters: { limit: "3" } }), context);

      expect(res.status).toBe(200);
      expect(res.data.items.map((b) => b.bookingId)).toEqual(["in1", "in2", "in3"]);
      expect(getBookingsByUserId).toHaveBeenCalledTimes(3);
    });

    it("stops after a bounded number of reads and gives the first page a 404", async () => {
      getBookingsByUserId.mockResolvedValue({ items: [joffreBooking], lastEvaluatedKey: { pk: { S: "p" }, sk: { S: "n" } } });

      const res = await handler(makeEvent(PARK_STAFF), context);

      expect(res.status).toBe(404);
      expect(getBookingsByUserId).toHaveBeenCalledTimes(10);
    });

    it("on a later page, out of reads with rows left, hands back a token that resumes where the reads stopped", async () => {
      const token = await issuedToken(PARK_STAFF);
      const readKey = { pk: { S: "p" }, sk: { S: "last" } };
      getBookingsByUserId.mockResolvedValue({ items: [joffreBooking], lastEvaluatedKey: readKey });

      const res = await handler(makeEvent({ ...PARK_STAFF, queryStringParameters: { lastEvaluatedKey: token } }), context);

      expect(res.status).toBe(200);
      expect(res.data.items).toEqual([]);
      expect(res.data.hasMore).toBe(true);
      expect(getBookingsByUserId).toHaveBeenCalledTimes(10);
      getBookingsByUserId.mockClear();
      getBookingsByUserId.mockResolvedValue({ items: [] });
      await handler(makeEvent({ ...PARK_STAFF, queryStringParameters: { lastEvaluatedKey: res.data.lastEvaluatedKey } }), context);
      expect(getBookingsByUserId).toHaveBeenCalledWith(MOCK_USER_ID, expect.objectContaining({ lastEvaluatedKey: readKey }));
    });

    it("gives Park Staff an empty list, not 404, when a date filter matches nothing (#743 review)", async () => {
      getBookingsByUserId.mockResolvedValue({ items: [] });

      const res = await handler(makeEvent({ ...PARK_STAFF, queryStringParameters: { startDate: "2030-01-01", endDate: "2030-12-31" } }), context);

      expect(res.status).toBe(200);
      expect(res.data.items).toEqual([]);
      expect(res.data.hasMore).toBe(false);
    });

    it("returns an empty later page (not 404) when it holds nothing in scope", async () => {
      const token = await issuedToken(PARK_STAFF);
      getBookingsByUserId.mockResolvedValueOnce({ items: [joffreBooking] });

      const res = await handler(makeEvent({ ...PARK_STAFF, queryStringParameters: { lastEvaluatedKey: token } }), context);

      expect(res.status).toBe(200);
      expect(res.data.items).toEqual([]);
      expect(res.data.hasMore).toBe(false);
    });

    it("still gives HQ Admin 200 with an empty list", async () => {
      getBookingsByUserId.mockResolvedValue({ items: [] });

      const res = await handler(makeEvent(HQ_ADMIN), context);

      expect(res.status).toBe(200);
      expect(res.data.items).toEqual([]);
    });

    it("shows HQ Admin every booking", async () => {
      getBookingsByUserId.mockResolvedValue({ items: [MOCK_BOOKING, joffreBooking] });

      expect((await handler(makeEvent(HQ_ADMIN), context)).data.items).toHaveLength(2);
    });

    it("scopes a record without a role to its limited-or-higher collections", async () => {
      getBookingsByUserId.mockResolvedValue({ items: [MOCK_BOOKING, joffreBooking] });

      const res = await handler(makeEvent({ permissions: LIMITED_PERMISSIONS }), context);

      expect(res.data.items.map((b) => b.bookingId)).toEqual(["abc123"]);
    });

    it("falls back to collectionId for a booking without facility keys, which Park Staff can't see", async () => {
      const oldBooking = { ...MOCK_BOOKING, facilityKeys: undefined };
      getBookingsByUserId.mockResolvedValue({ items: [oldBooking] });

      expect((await handler(makeEvent({ permissions: LIMITED_PERMISSIONS }), context)).status).toBe(200);
      expect((await handler(makeEvent(PARK_STAFF), context)).status).toBe(404);
    });

    it("refuses Park Staff with no facilities everything", async () => {
      getBookingsByUserId.mockResolvedValue({ items: [MOCK_BOOKING] });

      expect((await handler(makeEvent({ ...PARK_STAFF, facilities: [] }), context)).status).toBe(404);
    });
  });

  describe("page token", () => {
    it("round-trips: the issued token gets the same DynamoDB key back", async () => {
      const token = await issuedToken(PARK_STAFF);

      await handler(makeEvent({ ...PARK_STAFF, queryStringParameters: { lastEvaluatedKey: token } }), context);

      expect(getBookingsByUserId).toHaveBeenLastCalledWith(MOCK_USER_ID, expect.objectContaining({ lastEvaluatedKey: keyOf(MOCK_BOOKING) }));
    });

    it("accepts the token JSON-quoted, as the admin app sends it", async () => {
      const token = await issuedToken(PARK_STAFF);

      const res = await handler(makeEvent({ ...PARK_STAFF, queryStringParameters: { lastEvaluatedKey: JSON.stringify(token) } }), context);

      expect(res.status).toBe(200);
      expect(getBookingsByUserId).toHaveBeenLastCalledWith(MOCK_USER_ID, expect.objectContaining({ lastEvaluatedKey: keyOf(MOCK_BOOKING) }));
    });

    it("rejects a raw DynamoDB key with 400", async () => {
      const res = await handler(makeEvent({
        ...PARK_STAFF,
        queryStringParameters: { lastEvaluatedKey: JSON.stringify({ pk: "booking::other", sk: "x" }) },
      }), context);

      expect(res.status).toBe(400);
      expect(getBookingsByUserId).not.toHaveBeenCalled();
    });

    it("rejects a tampered token with 400", async () => {
      const token = await issuedToken(PARK_STAFF);
      const bytes = Buffer.from(token, "base64url");
      bytes[bytes.length - 1] ^= 1;
      getBookingsByUserId.mockClear();

      const res = await handler(makeEvent({ ...PARK_STAFF, queryStringParameters: { lastEvaluatedKey: bytes.toString("base64url") } }), context);

      expect(res.status).toBe(400);
      expect(getBookingsByUserId).not.toHaveBeenCalled();
    });

    it("can't be read: the key it carries never shows, even a booking outside the caller's scope (#743 review)", async () => {
      // Out of reads with rows left, the token carries the read key, here a row outside scope
      const outOfScope = { pk: { S: "booking::bcparks_0363::dayuse::joffreLakes::1" }, sk: { S: "2026-07-02::def456" }, userId: { S: MOCK_USER_ID } };
      const joffre = { ...MOCK_BOOKING, collectionId: "bcparks_0363", facilityKeys: [JOFFRE] };
      getBookingsByUserId.mockResolvedValueOnce({ items: [MOCK_BOOKING], lastEvaluatedKey: outOfScope });
      getBookingsByUserId.mockResolvedValue({ items: [joffre], lastEvaluatedKey: outOfScope });
      const res = await handler(makeEvent(PARK_STAFF), context);
      const token = res.data.lastEvaluatedKey;
      expect(typeof token).toBe("string");

      const decoded = Buffer.from(token, "base64url").toString("latin1");
      expect(decoded).not.toContain("bcparks_0363");
      expect(decoded).not.toContain("booking::");
      expect(decoded).not.toContain(MOCK_USER_ID);
    });

    it("resumes from the last booking returned when the page fills mid-read", async () => {
      const second = { ...MOCK_BOOKING, sk: "2026-06-30::b2", bookingId: "b2" };
      getBookingsByUserId.mockResolvedValueOnce({ items: [MOCK_BOOKING, second] });
      const first = await handler(makeEvent({ ...PARK_STAFF, queryStringParameters: { limit: "1" } }), context);
      getBookingsByUserId.mockClear();
      getBookingsByUserId.mockResolvedValueOnce({ items: [second] });

      const next = await handler(makeEvent({ ...PARK_STAFF, queryStringParameters: { limit: "1", lastEvaluatedKey: first.data.lastEvaluatedKey } }), context);

      expect(getBookingsByUserId).toHaveBeenCalledWith(MOCK_USER_ID, expect.objectContaining({ lastEvaluatedKey: keyOf(MOCK_BOOKING) }));
      expect(next.data.items.map((b) => b.bookingId)).toEqual(["b2"]);
      expect(next.data.hasMore).toBe(false);
    });

    it("refuses a token in the old signed format", async () => {
      const crypto = require("crypto");
      const payload = Buffer.from(JSON.stringify({ k: { pk: { S: "p" } }, u: MOCK_USER_ID, s: "admin-1" })).toString("base64url");
      const sig = crypto.createHmac("sha256", process.env.QR_SECRET_KEY).update(payload).digest("base64url");

      const res = await handler(makeEvent({ ...PARK_STAFF, queryStringParameters: { lastEvaluatedKey: `${payload}.${sig}` } }), context);

      expect(res.status).toBe(400);
    });

    it("rejects a token issued for another customer with 400", async () => {
      const token = await issuedToken(PARK_STAFF);
      getBookingsByUserId.mockClear();

      const res = await handler(makeEvent({
        ...PARK_STAFF,
        pathParameters: { userId: "another-customer" },
        queryStringParameters: { lastEvaluatedKey: token },
      }), context);

      expect(res.status).toBe(400);
      expect(getBookingsByUserId).not.toHaveBeenCalled();
    });

    it("rejects a token issued to another admin with 400", async () => {
      const token = await issuedToken({ ...PARK_STAFF, sub: "someone-else" });
      getBookingsByUserId.mockClear();

      const res = await handler(makeEvent({ ...PARK_STAFF, queryStringParameters: { lastEvaluatedKey: token } }), context);

      expect(res.status).toBe(400);
      expect(getBookingsByUserId).not.toHaveBeenCalled();
    });

    it("fails closed with 500 when the signing key is missing", async () => {
      const saved = process.env.QR_SECRET_KEY;
      delete process.env.QR_SECRET_KEY;
      try {
        getBookingsByUserId.mockResolvedValue({ items: [MOCK_BOOKING], lastEvaluatedKey: { pk: "p", sk: "s" } });
        expect((await handler(makeEvent(PARK_STAFF), context)).status).toBe(500);
      } finally {
        process.env.QR_SECRET_KEY = saved;
      }
    });
  });
});
