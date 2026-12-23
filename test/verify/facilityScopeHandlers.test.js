'use strict';

// #683: scan (GET /verify) and check-in/out (PUT /bookings/{id}/check-in|check-out) scoped to the caller's facilities.

process.env.QR_SECRET_KEY = 'test-secret-key-for-unit-tests-only';
process.env.ADMIN_ALTERED_FRONTEND_DOMAIN = 'admin.example.com';

const mockBatchWriteData = jest.fn();
const mockBatchTransactData = jest.fn();
jest.mock('/opt/dynamodb', () => ({
  ...jest.requireActual('/opt/dynamodb'),
  batchWriteData: (...a) => mockBatchWriteData(...a),
  batchTransactData: (...a) => mockBatchTransactData(...a),
}));
const mockGetBooking = jest.fn();
jest.mock('../../src/handlers/bookings/methods', () => ({ getBookingByBookingId: (...a) => mockGetBooking(...a) }));

const { unmarshall } = require('@aws-sdk/util-dynamodb');
const { generateQRURL } = require('../../lib/handlers/emailDispatch/qrCodeHelper');
const verify = require('../../src/handlers/verify/GET/admin').handler;
const checkIn = require('../../src/handlers/bookings/_bookingId/check-in/PUT/admin').handler;
const checkOut = require('../../src/handlers/bookings/_bookingId/check-out/PUT/admin').handler;

const RUBBLE = 'bcparks_7::dayuse::rubbleCreek';
const JOFFRE = 'bcparks_363::dayuse::joffreLakes';
const ALL = JSON.stringify({ superadmin: 'superadmin' });
const BOOKING_ID = 'BOOK-12345678';

const authorizer = (fields) => ({ isAuthenticated: 'true', principalId: 'sub-1', userId: 'sub-1', ...fields });
const callers = {
  alex: authorizer({ role: 'parkStaff', operatorId: 'op-1', permissions: '{}', facilities: JSON.stringify([RUBBLE]) }),
  hq: authorizer({ role: 'hqAdmin', permissions: ALL }),
  limited: authorizer({ permissions: JSON.stringify({ bcparks_7: 'limited' }) }),
  staff: authorizer({ permissions: JSON.stringify({ bcparks_7: 'staff' }) }),
  noTier: authorizer({ permissions: '{}' }),
};

const now = Date.now();
const booking = (fields = {}) => ({
  schema: 'booking',
  pk: 'booking::bcparks_7::dayuse::1::1',
  sk: `2027-07-01::${BOOKING_ID}`,
  bookingId: BOOKING_ID,
  status: 'confirmed',
  collectionId: 'bcparks_7',
  facilityKeys: [RUBBLE],
  reservationContext: { checkInTime: now - 60_000, checkOutTime: now + 3_600_000 },
  ...fields,
});

const hash = generateQRURL(BOOKING_ID).split('/').pop();
const scan = (caller, h = hash) => verify({ httpMethod: 'GET', pathParameters: { bookingId: BOOKING_ID, hash: h }, requestContext: { authorizer: caller } }, {});
const put = (handler, caller) => handler({ httpMethod: 'PUT', pathParameters: { bookingId: BOOKING_ID }, requestContext: { authorizer: caller } }, {});

const body = (res) => {
  const { serverTime, ...rest } = JSON.parse(res.body);
  return rest;
};
const lastAudit = () => unmarshall(mockBatchWriteData.mock.calls.find(([[row]]) => /FAILED|UNAUTHORIZED/.test(unmarshall(row).operation))[0][0]);
const notFound = () => Object.assign(new Error('Booking not found'), { data: { refusal: 'not_found' } });

beforeEach(() => jest.clearAllMocks());

describe('GET /verify for Park Staff', () => {
  it('verifies a pass at their facility', async () => {
    mockGetBooking.mockResolvedValue(booking());
    const res = await scan(callers.alex);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).data).toMatchObject({ bookingId: BOOKING_ID, status: 'confirmed' });
  });

  it('gives an out-of-scope pass, a missing booking, a wrong hash and a non-booking one identical 403, each audited with its reason', async () => {
    const cases = [
      [() => mockGetBooking.mockResolvedValue(booking({ facilityKeys: [JOFFRE], collectionId: 'bcparks_363' })), hash, 'Out of scope'],
      [() => mockGetBooking.mockResolvedValue(null), hash, 'Booking not found (null)'],
      [() => mockGetBooking.mockRejectedValue(notFound()), hash, 'Booking not found'],
      [() => mockGetBooking.mockResolvedValue(booking()), '0000000000000000', 'Invalid hash'],
      [() => mockGetBooking.mockResolvedValue(booking({ schema: 'bookingHold' })), hash, 'Booking not found (null)'],
      [() => mockGetBooking.mockResolvedValue(booking({ facilityKeys: undefined })), hash, 'Out of scope'],
    ];
    const bodies = [];
    for (const [arrange, h, reason] of cases) {
      jest.clearAllMocks();
      arrange();
      const res = await scan(callers.alex, h);
      expect(res.statusCode).toBe(403);
      bodies.push(body(res));
      expect(lastAudit()).toMatchObject({ operation: 'QR_VERIFY_FAILED', metadata: { reason } });
    }
    bodies.forEach((b) => expect(b).toEqual(bodies[0]));
  });
});

describe('GET /verify for other callers', () => {
  it('keeps HQ Admin on 200 and 400 as today', async () => {
    mockGetBooking.mockResolvedValue(booking({ facilityKeys: [JOFFRE] }));
    expect((await scan(callers.hq)).statusCode).toBe(200);
    expect((await scan(callers.hq, '0000000000000000')).statusCode).toBe(400);
  });

  it('lets a legacy limited record verify in its collection and refuses one elsewhere', async () => {
    mockGetBooking.mockResolvedValue(booking());
    expect((await scan(callers.limited)).statusCode).toBe(200);
    mockGetBooking.mockResolvedValue(booking({ facilityKeys: [JOFFRE], collectionId: 'bcparks_363' }));
    expect((await scan(callers.limited)).statusCode).toBe(403);
  });

  it('refuses a record with no tier at entry and audits it', async () => {
    const res = await scan(callers.noTier);
    expect(res.statusCode).toBe(403);
    expect(mockGetBooking).not.toHaveBeenCalled();
    expect(lastAudit()).toMatchObject({ operation: 'QR_VERIFY_UNAUTHORIZED' });
  });
});

describe.each([
  ['check-in', checkIn, 'BOOKING-CHECK-IN-FAILED', {}],
  ['check-out', checkOut, 'BOOKING-CHECK-OUT-FAILED', { checkedInTime: now - 1000 }],
])('PUT %s', (_, handler, failedOp, ready) => {
  it('lets Park Staff act on their facility\'s booking', async () => {
    mockGetBooking.mockResolvedValue(booking(ready));
    expect((await put(handler, callers.alex)).statusCode).toBe(200);
    expect(mockBatchTransactData).toHaveBeenCalledTimes(1);
  });

  it('gives an out-of-scope, missing, non-booking or keyless booking the same 403 before the status check, audited', async () => {
    const cases = [
      () => mockGetBooking.mockResolvedValue(booking({ ...ready, facilityKeys: [JOFFRE], collectionId: 'bcparks_363', status: 'cancelled' })),
      () => mockGetBooking.mockRejectedValue(notFound()),
      () => mockGetBooking.mockResolvedValue(booking({ ...ready, schema: 'bookingHold' })),
      () => mockGetBooking.mockResolvedValue(booking({ ...ready, facilityKeys: undefined })),
    ];
    const bodies = [];
    for (const arrange of cases) {
      jest.clearAllMocks();
      arrange();
      const res = await put(handler, callers.alex);
      expect(res.statusCode).toBe(403);
      bodies.push(body(res));
      expect(lastAudit()).toMatchObject({ operation: failedOp, metadata: { reason: 'Booking not found or out of scope' } });
      expect(mockBatchTransactData).not.toHaveBeenCalled();
    }
    bodies.forEach((b) => expect(b).toEqual(bodies[0]));
  });

  it('keeps HQ Admin working anywhere and lets legacy limited and staff records act in their collection', async () => {
    mockGetBooking.mockResolvedValue(booking({ ...ready, facilityKeys: [JOFFRE] }));
    expect((await put(handler, callers.hq)).statusCode).toBe(200);
    mockGetBooking.mockResolvedValue(booking(ready));
    expect((await put(handler, callers.limited)).statusCode).toBe(200);
    expect((await put(handler, callers.staff)).statusCode).toBe(200);
    mockGetBooking.mockResolvedValue(booking({ ...ready, facilityKeys: undefined }));
    expect((await put(handler, callers.limited)).statusCode).toBe(200); // falls back to the collection tier
  });
});
