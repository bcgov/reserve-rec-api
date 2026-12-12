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
}));

const { handler } = require("../admin");
const { getBookingsByUserId } = require("../../../../../methods");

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

// The first page's token, as the API issued it to `caller`.
async function issuedToken(caller = {}, key = { pk: `booking::${MOCK_USER_ID}`, sk: "2026-07-01::abc123" }) {
  getBookingsByUserId.mockResolvedValueOnce({ items: [MOCK_BOOKING], lastEvaluatedKey: key });
  const res = await handler(makeEvent(caller), {});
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

  it("requests newest-first ordering with a default limit", async () => {
    await handler(makeEvent(), context);

    expect(getBookingsByUserId).toHaveBeenCalledWith(MOCK_USER_ID, {
      startDate: null,
      endDate: null,
      limit: 20,
      lastEvaluatedKey: null,
      scanIndexForward: false,
    });
  });

  it("passes date filters and pagination through to the query", async () => {
    const token = await issuedToken({}, { pk: "booking::1", sk: "2026-01-01::x" });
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
      limit: 10,
      lastEvaluatedKey: { pk: "booking::1", sk: "2026-01-01::x" },
      scanIndexForward: false,
    });
  });

  it("caps the limit at 100", async () => {
    await handler(
      makeEvent({ queryStringParameters: { limit: "5000" } }),
      context
    );

    expect(getBookingsByUserId).toHaveBeenCalledWith(
      MOCK_USER_ID,
      expect.objectContaining({ limit: 100 })
    );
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

  it("surfaces the pagination key when more results remain", async () => {
    const lastEvaluatedKey = { pk: "booking::1", sk: "2026-07-01::abc123" };
    getBookingsByUserId.mockResolvedValue({
      items: [MOCK_BOOKING],
      lastEvaluatedKey,
    });

    const res = await handler(makeEvent(), context);

    expect(res.status).toBe(200);
    expect(res.data.hasMore).toBe(true);
    // Opaque: the raw DynamoDB key isn't readable or editable by the caller
    expect(typeof res.data.lastEvaluatedKey).toBe("string");
    expect(res.data.lastEvaluatedKey).not.toContain("booking::1");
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
        .mockResolvedValueOnce({ items: [joffreBooking], lastEvaluatedKey: { pk: "p", sk: "1" } })
        .mockResolvedValueOnce({ items: [joffreBooking], lastEvaluatedKey: { pk: "p", sk: "2" } })
        .mockResolvedValueOnce({ items: [MOCK_BOOKING] });

      const res = await handler(makeEvent(PARK_STAFF), context);

      expect(res.status).toBe(200);
      expect(res.data.items.map((b) => b.bookingId)).toEqual(["abc123"]);
      expect(res.data.hasMore).toBe(false);
      expect(getBookingsByUserId).toHaveBeenNthCalledWith(3, MOCK_USER_ID, expect.objectContaining({ lastEvaluatedKey: { pk: "p", sk: "2" } }));
    });

    it("stops after a bounded number of reads and gives the first page a 404", async () => {
      getBookingsByUserId.mockResolvedValue({ items: [joffreBooking], lastEvaluatedKey: { pk: "p", sk: "n" } });

      const res = await handler(makeEvent(PARK_STAFF), context);

      expect(res.status).toBe(404);
      expect(getBookingsByUserId).toHaveBeenCalledTimes(5);
    });

    it("does not read further for HQ Admin, who sees every booking", async () => {
      getBookingsByUserId.mockResolvedValue({ items: [], lastEvaluatedKey: { pk: "p", sk: "n" } });

      await handler(makeEvent(HQ_ADMIN), context);

      expect(getBookingsByUserId).toHaveBeenCalledTimes(1);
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
      const key = { pk: `booking::${MOCK_USER_ID}`, sk: "2026-07-01::abc123" };
      const token = await issuedToken(PARK_STAFF, key);

      await handler(makeEvent({ ...PARK_STAFF, queryStringParameters: { lastEvaluatedKey: token } }), context);

      expect(getBookingsByUserId).toHaveBeenLastCalledWith(MOCK_USER_ID, expect.objectContaining({ lastEvaluatedKey: key }));
    });

    it("accepts the token JSON-quoted, as the admin app sends it", async () => {
      const key = { pk: `booking::${MOCK_USER_ID}`, sk: "2026-07-01::abc123" };
      const token = await issuedToken(PARK_STAFF, key);

      const res = await handler(makeEvent({ ...PARK_STAFF, queryStringParameters: { lastEvaluatedKey: JSON.stringify(token) } }), context);

      expect(res.status).toBe(200);
      expect(getBookingsByUserId).toHaveBeenLastCalledWith(MOCK_USER_ID, expect.objectContaining({ lastEvaluatedKey: key }));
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
      const [payload, sig] = token.split(".");
      const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url")), k: { pk: "booking::other", sk: "x" } })).toString("base64url");
      getBookingsByUserId.mockClear();

      const res = await handler(makeEvent({ ...PARK_STAFF, queryStringParameters: { lastEvaluatedKey: `${forged}.${sig}` } }), context);

      expect(res.status).toBe(400);
      expect(getBookingsByUserId).not.toHaveBeenCalled();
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
