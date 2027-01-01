'use strict';

const mockRunQuery = jest.fn();
const mockGetOne = jest.fn();
jest.mock('/opt/dynamodb', () => ({
  runQuery: (...a) => mockRunQuery(...a),
  getOne: (...a) => mockGetOne(...a),
  TRANSACTIONAL_DATA_TABLE_NAME: 'trans',
  REFERENCE_DATA_TABLE_NAME: 'ref',
}));

const { handler } = require('../../src/handlers/reports/GET/admin');

// Rows by pk, and relationship rows by gsipk; runQuery honours begins_with on the sort key like DynamoDB would.
function useTables(rows) {
  mockRunQuery.mockImplementation(async (q) => {
    const v = q.ExpressionAttributeValues;
    if (v[':gsipk']) {
      return { items: (rows[v[':gsipk'].S] || []).filter((r) => r.gsisk.startsWith(v[':gsisk']?.S ?? '')) };
    }
    const skPrefix = v[':sk']?.S ?? v[':activityType']?.S ?? '';
    const items = (rows[v[':pk'].S] || []).filter((r) => String(r.sk).startsWith(skPrefix));
    return { items };
  });
}

// Relationship row linking facility (pk1) to activity (pk2), as the GSI returns it.
const link = (facility, activity) => ({
  pk: `rel::${facility.pk}::${facility.sk}`, sk: `${activity.pk}::${activity.sk}`,
  gsipk: `rel::${activity.pk}::${activity.sk}`, gsisk: `${facility.pk}::${facility.sk}`,
  pk1: facility.pk, sk1: facility.sk, pk2: activity.pk, sk2: activity.sk,
});
const DAYUSE_1 = { pk: 'activity::bcparks_7', sk: 'dayuse::1' };
const GOLD_CREEK = { pk: 'facility::bcparks_7', sk: 'trail::9' };

const staff = (collectionId) => JSON.stringify({ [collectionId]: 'staff' });
const event = (qs, permissions = staff('bcparks_7'), roleFields = {}) => ({
  httpMethod: 'GET',
  queryStringParameters: qs,
  requestContext: { authorizer: { principalId: 'admin-1', permissions, ...roleFields } },
});
const body = (res) => JSON.parse(res.body);

const vehicleBooking = {
  sk: '2026-07-01::b1',
  bookingId: 'B-1',
  status: 'confirmed',
  activitySubType: 'vehicleParking',
  startDate: '2026-07-01',
  namedOccupant: {
    firstName: 'Ada', lastName: 'Lovelace',
    contactInfo: { email: 'ada@example.com', homePhone: '250-555-0100', streetAddress: '1 Main', province: 'BC', country: 'CA', postalCode: 'V8V1A1' },
  },
  vehicleInformation: [{ licensePlate: 'ABC123' }],
};
const trailBooking = {
  sk: '2026-07-01::b2',
  globalId: 'G-2',
  status: 'confirmed',
  activitySubType: 'trailUse',
  startDate: '2026-07-01',
  partyInformation: { adult: 2, child: 1, senior: 1, youth: 1 },
};

describe('GET /reports/daily-passes', () => {
  beforeEach(() => {
    mockRunQuery.mockReset();
    mockGetOne.mockReset().mockResolvedValue({ displayName: 'Golden Ears' });
  });

  it('answers CORS preflight without touching the database', async () => {
    const res = await handler({ httpMethod: 'OPTIONS' }, {});
    expect(res.statusCode).toBe(200);
    expect(mockRunQuery).not.toHaveBeenCalled();
  });

  it.each([
    [{}, 'collectionId or facilityKeys is required'],
    [{ collectionId: 'bcparks_7' }, 'arrivalDate is required'],
    [{ collectionId: 'bcparks_7', arrivalDate: '2026/07/01' }, 'arrivalDate must be in YYYY-MM-DD format'],
  ])('rejects %j with 400', async (qs, msg) => {
    const res = await handler(event(qs), {});
    expect(res.statusCode).toBe(400);
    expect(body(res).msg).toBe(msg);
  });

  it('rejects an admin without staff on the collection', async () => {
    const res = await handler(event({ collectionId: 'bcparks_7', arrivalDate: '2026-07-01' }, staff('bcparks_8')), {});
    expect(res.statusCode).toBe(403);
    expect(mockRunQuery).not.toHaveBeenCalled();
  });

  it('returns an empty report when the park has no day-use activities', async () => {
    useTables({});
    const res = await handler(event({ collectionId: 'bcparks_7', arrivalDate: '2026-07-01' }), {});
    expect(res.statusCode).toBe(200);
    expect(body(res).data).toEqual({ items: [], count: 0, collectionId: 'bcparks_7', arrivalDate: '2026-07-01' });
  });

  it('formats bookings across products with park and the facility name from the relationship', async () => {
    useTables({
      'activity::bcparks_7': [
        { sk: 'dayuse::1', activityType: 'dayuse', activityId: '1' },
        { sk: 'backcountry::2', activityType: 'backcountry', activityId: '2' },
      ],
      'rel::activity::bcparks_7::dayuse::1': [link(GOLD_CREEK, DAYUSE_1)],
      'product::bcparks_7::dayuse::1': [{ sk: 'p1' }, { sk: 'p2' }],
      'booking::bcparks_7::dayuse::1::p1': [vehicleBooking, { ...vehicleBooking, sk: '2026-07-02::x', bookingId: 'OTHER-DAY' }],
      'booking::bcparks_7::dayuse::1::p2': [trailBooking],
      'facility::bcparks_7': [{ sk: 'trail::9', displayName: 'Gold Creek' }],
    });

    const res = await handler(event({ collectionId: 'bcparks_7', arrivalDate: '2026-07-01' }), {});
    const data = body(res).data;

    expect(res.statusCode).toBe(200);
    expect(data.count).toBe(2);
    expect(data.items[0]).toEqual({
      accountName: 'Ada Lovelace',
      emailAddress: 'ada@example.com',
      phoneNumber: '250-555-0100',
      streetAddress: '1 Main',
      provinceTerritory: 'BC',
      country: 'CA',
      postalCode: 'V8V1A1',
      licensePlate: 'ABC123',
      reservationNumber: 'B-1',
      transactionStatus: 'Reserved',
      park: 'Golden Ears (bcparks_7)',
      facility: 'Gold Creek',
      arrivalDate: '2026-07-01',
      passType: 'Vehicle',
      vehiclePassReservedCount: 1,
      vehiclePassCancelledCount: 0,
      trailPassesReservedCount: 0,
      trailPassesCancelledCount: 0,
    });
    expect(data.items[1]).toMatchObject({
      accountName: '',
      reservationNumber: 'G-2',
      passType: 'Trail',
      trailPassesReservedCount: 5,
      vehiclePassReservedCount: 0,
    });
  });

  it.each([
    ['cancelled', 'Cancelled'],
    ['held', 'held'],
    [undefined, ''],
  ])('maps booking status %s to %s and counts no reserved passes', async (status, label) => {
    useTables({
      'activity::bcparks_7': [{ sk: 'dayuse::1', activityType: 'dayuse', activityId: '1' }],
      'product::bcparks_7::dayuse::1': [{ sk: 'p1' }],
      'booking::bcparks_7::dayuse::1::p1': [{ ...trailBooking, status, displayName: 'Booking name' }],
    });
    const res = await handler(event({ collectionId: 'bcparks_7', arrivalDate: '2026-07-01' }), {});
    expect(body(res).data.items[0]).toMatchObject({ transactionStatus: label, trailPassesReservedCount: 0, facility: 'Booking name' });
  });

  it('falls back to the bare collectionId when the park lookup fails or has no name', async () => {
    useTables({
      'activity::bcparks_7': [{ sk: 'dayuse::1', activityType: 'dayuse', activityId: '1' }],
      'product::bcparks_7::dayuse::1': [{ sk: 'p1' }],
      'booking::bcparks_7::dayuse::1::p1': [vehicleBooking],
    });
    mockGetOne.mockRejectedValueOnce(new Error('gone'));
    let res = await handler(event({ collectionId: 'bcparks_7', arrivalDate: '2026-07-01' }), {});
    expect(body(res).data.items[0]).toMatchObject({ park: 'bcparks_7', facility: '' });

    mockGetOne.mockResolvedValueOnce({});
    res = await handler(event({ collectionId: 'bcparks_7', arrivalDate: '2026-07-01' }), {});
    expect(body(res).data.items[0].park).toBe('bcparks_7');
  });

  it('leaves the facility blank when its lookup fails', async () => {
    useTables({
      'activity::bcparks_7': [{ sk: 'dayuse::1', activityType: 'dayuse', activityId: '1' }],
      'rel::activity::bcparks_7::dayuse::1': [link(GOLD_CREEK, DAYUSE_1)],
      'product::bcparks_7::dayuse::1': [{ sk: 'p1' }],
      'booking::bcparks_7::dayuse::1::p1': [vehicleBooking],
    });
    const tables = mockRunQuery.getMockImplementation();
    mockRunQuery.mockImplementation(async (q) => {
      if (q.ExpressionAttributeValues[':pk']?.S.startsWith('facility::')) throw new Error('throttled');
      return tables(q);
    });
    const res = await handler(event({ collectionId: 'bcparks_7', arrivalDate: '2026-07-01' }), {});
    expect(res.statusCode).toBe(200);
    expect(body(res).data.items[0].facility).toBe('');
  });

  it.each([
    ['activity::', 'Error fetching activities'],
    ['product::', 'Error fetching products'],
    ['booking::', 'Error fetching bookings'],
  ])('returns 400 when the %s query fails', async (prefix, msg) => {
    useTables({
      'activity::bcparks_7': [{ sk: 'dayuse::1', activityType: 'dayuse', activityId: '1' }],
      'product::bcparks_7::dayuse::1': [{ sk: 'p1' }],
    });
    const tables = mockRunQuery.getMockImplementation();
    mockRunQuery.mockImplementation(async (q) => {
      if (q.ExpressionAttributeValues[':pk']?.S.startsWith(prefix)) throw new Error('throttled');
      return tables(q);
    });
    const res = await handler(event({ collectionId: 'bcparks_7', arrivalDate: '2026-07-01' }), {});
    expect(res.statusCode).toBe(400);
    expect(body(res)).toMatchObject({ msg, error: 'throttled' });
  });
});

describe('GET /reports/daily-passes with facilityKeys (#683)', () => {
  const GOLD = 'bcparks_7::trail::9';
  const ALOUETTE = 'bcparks_7::trail::10';
  const JOFFRE = 'bcparks_363::trail::1';
  const ALOUETTE_FACILITY = { pk: 'facility::bcparks_7', sk: 'trail::10' };
  const BACKCOUNTRY_2 = { pk: 'activity::bcparks_7', sk: 'backcountry::2' };
  const SUPERADMIN = JSON.stringify({ superadmin: 'superadmin' });
  const parkStaff = (keys) => ['{}', { role: 'parkStaff', facilities: JSON.stringify(keys) }];
  const hqAdmin = [SUPERADMIN, { role: 'hqAdmin' }];
  const at = (bookingId, facilityKeys) => ({ ...vehicleBooking, sk: `2026-07-01::${bookingId}`, bookingId, facilityKeys });

  beforeEach(() => {
    mockRunQuery.mockReset();
    mockGetOne.mockReset().mockResolvedValue({ displayName: 'Golden Ears' });
    // Gold Creek and Alouette both link to day-use 1; Gold Creek also links to a backcountry activity.
    useTables({
      'rel::facility::bcparks_7::trail::9': [link(GOLD_CREEK, DAYUSE_1), link(GOLD_CREEK, BACKCOUNTRY_2)],
      'rel::facility::bcparks_7::trail::10': [link(ALOUETTE_FACILITY, DAYUSE_1)],
      'product::bcparks_7::dayuse::1': [{ sk: 'p1' }],
      'product::bcparks_7::backcountry::2': [{ sk: 'p1' }],
      'booking::bcparks_7::dayuse::1::p1': [at('GOLD', [GOLD]), at('ALOUETTE', [ALOUETTE]), at('NO-KEYS')],
      'booking::bcparks_7::backcountry::2::p1': [at('BACKCOUNTRY', [GOLD])],
      // Gold Creek is the activity's first linked facility.
      'rel::activity::bcparks_7::dayuse::1': [link(GOLD_CREEK, DAYUSE_1), link(ALOUETTE_FACILITY, DAYUSE_1)],
      'facility::bcparks_7': [{ sk: 'trail::9', displayName: 'Gold Creek' }, { sk: 'trail::10', displayName: 'Alouette' }],
    });
  });
  const SCOPED_COLUMNS = [
    'accountName', 'emailAddress', 'licensePlate', 'reservationNumber', 'transactionStatus', 'park', 'facility',
    'arrivalDate', 'passType', 'vehiclePassReservedCount', 'vehiclePassCancelledCount', 'trailPassesReservedCount',
    'trailPassesCancelledCount',
  ];
  const run = (qs, [permissions, roleFields]) => handler(event({ arrivalDate: '2026-07-01', ...qs }, permissions, roleFields), {});
  const ids = (res) => body(res).data.items.map((row) => row.reservationNumber);

  it('gives Park Staff only day-use bookings at their facility, without phone or address', async () => {
    const res = await run({ facilityKeys: GOLD }, parkStaff([GOLD]));
    expect(res.statusCode).toBe(200);
    expect(ids(res)).toEqual(['GOLD']);
    const row = body(res).data.items[0];
    expect(row).toMatchObject({ accountName: 'Ada Lovelace', emailAddress: 'ada@example.com', licensePlate: 'ABC123', park: 'Golden Ears (bcparks_7)' });
    // Exact column set, so a new report column fails here instead of reaching Park Staff.
    expect(Object.keys(row)).toEqual(SCOPED_COLUMNS);
  });

  it('labels rows with the requested facility, not the activity\'s first one', async () => {
    const res = await run({ facilityKeys: ALOUETTE }, parkStaff([ALOUETTE]));
    expect(ids(res)).toEqual(['ALOUETTE']);
    expect(body(res).data.items[0].facility).toBe('Alouette');
  });

  it('labels each row with its own facility when two facilities share an activity', async () => {
    const res = await run({ facilityKeys: `${GOLD},${ALOUETTE}` }, parkStaff([GOLD, ALOUETTE]));
    expect(body(res).data.items.map((row) => [row.reservationNumber, row.facility]))
      .toEqual([['GOLD', 'Gold Creek'], ['ALOUETTE', 'Alouette']]);
  });

  it('echoes the requested facilityKeys back', async () => {
    const res = await run({ facilityKeys: `${GOLD},${ALOUETTE}` }, parkStaff([GOLD, ALOUETTE]));
    expect(body(res).data).toMatchObject({ facilityKeys: [GOLD, ALOUETTE], arrivalDate: '2026-07-01' });
    expect(body(res).data).not.toHaveProperty('collectionId');
  });

  it('echoes facilityKeys on an empty report too', async () => {
    const res = await run({ facilityKeys: JOFFRE }, hqAdmin);
    expect(body(res).data).toEqual({ items: [], count: 0, facilityKeys: [JOFFRE], arrivalDate: '2026-07-01' });
  });

  it('asks runQuery for every page of activities, products and bookings', async () => {
    await run({ collectionId: 'bcparks_7' }, hqAdmin);
    const reads = mockRunQuery.mock.calls.filter(([q]) => /^(activity|product|booking)::/.test(q.ExpressionAttributeValues[':pk']?.S));
    expect(reads.length).toBeGreaterThan(0);
    reads.forEach((call) => expect(call[3]).toBe(false));
  });

  it.each([
    ['another facility', JOFFRE],
    ['their facility and another together', `${GOLD},${JOFFRE}`],
  ])('refuses Park Staff for %s with 403', async (_, facilityKeys) => {
    const res = await run({ facilityKeys }, parkStaff([GOLD]));
    expect(res.statusCode).toBe(403);
    expect(mockRunQuery).not.toHaveBeenCalled();
  });

  it('refuses Park Staff on the collection-only path with 403', async () => {
    const res = await run({ collectionId: 'bcparks_7' }, parkStaff([GOLD]));
    expect(res.statusCode).toBe(403);
  });

  it('rejects a malformed facility key with 400', async () => {
    const res = await run({ facilityKeys: 'trail::9' }, parkStaff([GOLD]));
    expect(res.statusCode).toBe(400);
  });

  it('refuses a legacy record without a tier in the facility\'s collection', async () => {
    const res = await run({ facilityKeys: GOLD }, [staff('bcparks_8')]);
    expect(res.statusCode).toBe(403);
  });

  it('gives a legacy limited record the scoped report on the facilityKeys path only', async () => {
    const limited = [JSON.stringify({ bcparks_7: 'limited' })];
    const res = await run({ facilityKeys: GOLD }, limited);
    expect(ids(res)).toEqual(['GOLD']);
    expect(body(res).data.items[0]).not.toHaveProperty('phoneNumber');
    expect((await run({ collectionId: 'bcparks_7' }, limited)).statusCode).toBe(403);
  });

  it('gives HQ Admin only the requested facility\'s bookings, with all fields', async () => {
    const res = await run({ facilityKeys: GOLD }, hqAdmin);
    expect(ids(res)).toEqual(['GOLD']);
    expect(body(res).data.items[0]).toMatchObject({ phoneNumber: '250-555-0100', facility: 'Gold Creek' });
  });

  it('looks up the activity\'s facility once per activity and each facility name once, not per booking', async () => {
    useTables({
      'activity::bcparks_7': [{ sk: 'dayuse::1', activityType: 'dayuse', activityId: '1' }],
      'rel::activity::bcparks_7::dayuse::1': [link(GOLD_CREEK, DAYUSE_1)],
      'product::bcparks_7::dayuse::1': [{ sk: 'p1' }],
      'rel::facility::bcparks_7::trail::9': [link(GOLD_CREEK, DAYUSE_1)],
      'booking::bcparks_7::dayuse::1::p1': [at('A', [GOLD]), at('B', [GOLD]), at('C'), at('D', [ALOUETTE])],
      'facility::bcparks_7': [{ sk: 'trail::9', displayName: 'Gold Creek' }],
    });
    const byPark = await run({ collectionId: 'bcparks_7' }, hqAdmin);
    expect(body(byPark).data.count).toBe(4);
    const count = (prefix) => mockRunQuery.mock.calls.filter(([q]) =>
      (q.ExpressionAttributeValues[':gsipk'] ?? q.ExpressionAttributeValues[':pk'])?.S.startsWith(prefix)).length;
    expect(count('rel::activity::')).toBe(1);
    expect(count('facility::')).toBe(1);

    mockRunQuery.mockClear();
    const byFacility = await run({ facilityKeys: GOLD }, hqAdmin);
    expect(ids(byFacility)).toEqual(['A', 'B']);
    expect(count('rel::activity::')).toBe(0);
    expect(count('facility::')).toBe(1);
  });

  it('gives HQ Admin keyless bookings only when asking by park', async () => {
    useTables({
      'activity::bcparks_7': [{ sk: 'dayuse::1', activityType: 'dayuse', activityId: '1' }],
      'rel::activity::bcparks_7::dayuse::1': [link(GOLD_CREEK, DAYUSE_1)],
      'product::bcparks_7::dayuse::1': [{ sk: 'p1' }],
      'booking::bcparks_7::dayuse::1::p1': [at('GOLD', [GOLD]), at('NO-KEYS')],
      'facility::bcparks_7': [{ sk: 'trail::9', displayName: 'Gold Creek' }],
    });
    const res = await run({ collectionId: 'bcparks_7' }, hqAdmin);
    expect(ids(res)).toEqual(['GOLD', 'NO-KEYS']);
    expect(body(res).data.items[1].facility).toBe('Gold Creek');
  });

  it('gives a legacy staff record the scoped report by facility and the full one by park, on purpose', async () => {
    const legacyStaff = [staff('bcparks_7')];
    const byFacility = await run({ facilityKeys: GOLD }, legacyStaff);
    expect(ids(byFacility)).toEqual(['GOLD']);
    expect(Object.keys(body(byFacility).data.items[0])).toEqual(SCOPED_COLUMNS);
    useTables({
      'activity::bcparks_7': [{ sk: 'dayuse::1', activityType: 'dayuse', activityId: '1' }],
      'product::bcparks_7::dayuse::1': [{ sk: 'p1' }],
      'booking::bcparks_7::dayuse::1::p1': [at('GOLD', [GOLD])],
    });
    const byPark = await run({ collectionId: 'bcparks_7' }, legacyStaff);
    expect(byPark.statusCode).toBe(200);
    expect(body(byPark).data.items[0]).toHaveProperty('phoneNumber', '250-555-0100');
  });

  it('lists each booking once when two requested facilities share an activity', async () => {
    const res = await run({ facilityKeys: `${GOLD},${ALOUETTE}` }, parkStaff([GOLD, ALOUETTE]));
    expect(ids(res)).toEqual(['GOLD', 'ALOUETTE']);
  });
});
