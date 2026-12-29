'use strict';

jest.mock('/opt/base', () => ({
  ...jest.requireActual('../../src/layers/base/base'),
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
  sendResponse: jest.fn((code, data, message) => ({ statusCode: code, body: JSON.stringify({ message, data }) })),
}));

jest.mock('../../src/handlers/waiting-room/utils/dynamodb', () => ({
  listMode2Schedules: jest.fn(),
  getMode2Schedule: jest.fn(),
  putMode2Schedule: jest.fn(),
  deleteMode2Schedule: jest.fn(),
  getMode2Run: jest.fn(),
  listMode2Runs: jest.fn(),
}));

jest.mock('../../src/handlers/admin-realtime/publish', () => ({ publish: jest.fn() }));

const db = require('../../src/handlers/waiting-room/utils/dynamodb');
const { publish } = require('../../src/handlers/admin-realtime/publish');
const { handler } = require('../../src/handlers/waiting-room/admin/mode2-schedules');

const NOW = Date.parse('2026-12-16T20:00:00Z'); // 13:00 local
const SUPERADMIN = { superadmin: 'superadmin' };

let store;
let todayRun;

const call = (httpMethod, { body, scheduleId, query, permissions = SUPERADMIN } = {}) => handler({
  httpMethod,
  requestContext: { authorizer: { principalId: 'admin-sub', permissions: JSON.stringify(permissions) } },
  ...(scheduleId && { pathParameters: { scheduleId } }),
  ...(query && { queryStringParameters: query }),
  ...(body && { body: JSON.stringify(body) }),
}).then(res => ({ status: res.statusCode, ...JSON.parse(res.body) }));

const once = {
  kind: 'once', date: '2026-12-17', onAt: '06:55', firstReleaseAt: '07:01', stayOnMinutes: 60,
  batchSize: 100, releaseIntervalSeconds: 120, releaseMode: 'auto',
};
const daily = { ...once, kind: 'daily', date: undefined, startDate: '2026-12-17' };

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  store = {};
  todayRun = null;
  db.listMode2Schedules.mockImplementation(async off => Object.values(store).filter(s => (s.offering ?? 'dayuse') === off));
  db.getMode2Schedule.mockImplementation(async id => store[id] ?? null);
  db.putMode2Schedule.mockImplementation(async (s, expected) => {
    if (expected ? store[s.scheduleId]?.updatedAt !== expected : store[s.scheduleId]) return false;
    store[s.scheduleId] = s;
    return true;
  });
  db.deleteMode2Schedule.mockImplementation(async (id) => {
    const deleted = store[id] ?? null;
    delete store[id];
    return deleted;
  });
  db.getMode2Run.mockImplementation(async () => todayRun);
  db.listMode2Runs.mockResolvedValue([]);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('superadmin only', () => {
  it.each([
    ['GET', {}],
    ['POST', { body: once }],
    ['PUT', { body: once, scheduleId: 's1' }],
    ['DELETE', { scheduleId: 's1' }],
  ])('%s refuses a non-superadmin with 403 before touching the table', async (method, opts) => {
    const res = await call(method, { ...opts, permissions: { bcparks_1: 'staff' } });
    expect(res.status).toBe(403);
    const dbCalls = Object.values(db).flatMap(fn => fn.mock.calls);
    expect(dbCalls).toHaveLength(0);
  });
});

describe('POST', () => {
  it('creates a once schedule with server-made fields', async () => {
    const res = await call('POST', { body: once });
    expect(res.status).toBe(201);
    const { schedule } = res.data;
    expect(schedule).toMatchObject({
      ...once, enabled: true, createdBy: 'admin-sub', updatedBy: 'admin-sub',
      createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(),
    });
    expect(schedule.scheduleId).toEqual(expect.any(String));
    expect(store[schedule.scheduleId]).toEqual(schedule);
  });

  it('creates a daily schedule from now on and drops past skip dates', async () => {
    const res = await call('POST', { body: { ...daily, skipDates: ['2026-12-25', '2026-12-01', '2026-12-25'] } });
    expect(res.status).toBe(201);
    expect(res.data.schedule).toMatchObject({ endDate: null, skipDates: ['2026-12-25'] });
    expect(res.data.schedule).not.toHaveProperty('date');
  });

  it('stores no firstReleaseAt in manual release mode', async () => {
    const res = await call('POST', { body: { ...once, releaseMode: 'manual', firstReleaseAt: undefined } });
    expect(res.status).toBe(201);
    expect(res.data.schedule).not.toHaveProperty('firstReleaseAt');
  });

  it.each([
    ['an unknown kind', { kind: 'weekly' }, 'kind must be once or daily'],
    ['a bad onAt', { onAt: '7:00' }, 'onAt must be a time as HH:MM'],
    ['no firstReleaseAt in auto mode', { firstReleaseAt: undefined }, 'firstReleaseAt must be a time as HH:MM'],
    ['a firstReleaseAt in manual mode', { releaseMode: 'manual' }, 'firstReleaseAt applies to auto release only'],
    ['a first release under 2 minutes after onAt', { firstReleaseAt: '06:56' }, 'firstReleaseAt must be at least 2 minutes after onAt'],
    ['no stayOnMinutes', { stayOnMinutes: undefined }, 'stayOnMinutes must be a whole number from 15 to 180'],
    ['stayOnMinutes under 15', { stayOnMinutes: 14 }, 'stayOnMinutes must be a whole number from 15 to 180'],
    ['stayOnMinutes over 180', { stayOnMinutes: 181 }, 'stayOnMinutes must be a whole number from 15 to 180'],
    ['an end time on the next day', { onAt: '22:00', firstReleaseAt: '22:05', stayOnMinutes: 120 }, 'Mode 2 must turn off on the same day it turns on'],
    ['a batch size of 0', { batchSize: 0 }, 'batchSize must be between 1 and 10000'],
    ['a release interval under 30 s', { releaseIntervalSeconds: 10 }, 'releaseIntervalSeconds must be between 30 and 86400'],
    ['a bad date', { date: '2026-02-30' }, 'date must be a date as YYYY-MM-DD'],
    ['a past date', { date: '2026-12-15' }, 'That date and on time have already passed'],
    ['an on time already passed today', { date: '2026-12-16', onAt: '12:00', firstReleaseAt: '12:05' }, 'That date and on time have already passed'],
  ])('refuses a once with %s', async (_name, change, message) => {
    const res = await call('POST', { body: { ...once, ...change } });
    expect(res.status).toBe(400);
    expect(res.message).toBe(message);
    expect(db.putMode2Schedule).not.toHaveBeenCalled();
  });

  it.each([
    ['a bad startDate', { startDate: '17-12-2026' }, 'startDate must be a date as YYYY-MM-DD'],
    ['an endDate before startDate', { endDate: '2026-12-10' }, 'endDate must be a date as YYYY-MM-DD, on or after startDate'],
    ['a bad skip date', { skipDates: ['tomorrow'] }, 'skipDates must be dates as YYYY-MM-DD'],
  ])('refuses a daily with %s', async (_name, change, message) => {
    const res = await call('POST', { body: { ...daily, ...change } });
    expect(res.status).toBe(400);
    expect(res.message).toBe(message);
  });

  it('refuses a second once on the same date', async () => {
    await call('POST', { body: once });
    const res = await call('POST', { body: { ...once, onAt: '08:00', firstReleaseAt: '08:05' } });
    expect(res.status).toBe(400);
    expect(res.message).toBe('A one-date schedule already exists for 2026-12-17');
  });

  it('refuses a daily whose dates overlap another daily, paused or not', async () => {
    await call('POST', { body: { ...daily, endDate: '2026-12-31', enabled: false } });
    const res = await call('POST', { body: { ...daily, startDate: '2026-12-31' } });
    expect(res.status).toBe(400);
    expect(res.message).toBe('A daily schedule already covers some of these dates');
    expect((await call('POST', { body: { ...daily, startDate: '2027-01-01' } })).status).toBe(201);
  });

  it('refuses a once for today after today\'s scheduled on has run', async () => {
    todayRun = { date: '2026-12-16', scheduleId: 'daily-1', on: { result: 'ok' } };
    const res = await call('POST', { body: { ...once, date: '2026-12-16', onAt: '15:00', firstReleaseAt: '15:05' } });
    expect(res.status).toBe(400);
    expect(res.message).toBe('A schedule already ran today; change Mode 2 by hand for today');
  });
});

describe('GET', () => {
  it('lists schedules with their next on and off, and recent runs from the last 3 local dates', async () => {
    await call('POST', { body: { ...daily, startDate: '2026-12-01', skipDates: ['2026-12-17'] } });
    await call('POST', { body: { ...once, date: '2026-12-20', enabled: false } });
    db.listMode2Runs.mockResolvedValue([
      { date: '2026-12-16', scheduleId: 's', queueId: 'q', on: { result: 'ok', message: 'Turned on', at: 'x' }, ttl: 1 },
    ]);

    const res = await call('GET');

    expect(res.status).toBe(200);
    expect(db.listMode2Runs).toHaveBeenCalledWith('2026-12-14', 'dayuse');
    const [dailyOut, pausedOnce] = res.data.schedules;
    // Today's 06:55 has passed and the 17th is skipped.
    expect(dailyOut).toMatchObject({ nextOnAt: '2026-12-18T13:55:00.000Z', nextOffAt: '2026-12-18T15:01:00.000Z' });
    expect(pausedOnce).toMatchObject({ nextOnAt: null, nextOffAt: null });
    expect(res.data.runs).toEqual([
      { date: '2026-12-16', scheduleId: 's', queueId: 'q', on: { result: 'ok', message: 'Turned on', at: 'x' }, off: null },
    ]);
  });
});

describe('per offering', () => {
  const backcountryDaily = { ...daily, offering: 'backcountry' };

  it('checks overlap within one offering only', async () => {
    expect((await call('POST', { body: daily })).status).toBe(201);
    const res = await call('POST', { body: backcountryDaily });
    expect(res.status).toBe(201);
    expect(res.data.schedule.offering).toBe('backcountry');
    expect((await call('POST', { body: backcountryDaily })).message).toBe('A daily schedule already covers some of these dates');
  });

  it("lists only the asked offering's schedules and runs; none asked is day use", async () => {
    await call('POST', { body: daily });
    await call('POST', { body: backcountryDaily });

    const backcountry = await call('GET', { query: { offering: 'backcountry' } });
    expect(backcountry.data.schedules.map(s => s.offering)).toEqual(['backcountry']);
    expect(db.listMode2Runs).toHaveBeenLastCalledWith('2026-12-14', 'backcountry');

    const dayUse = await call('GET');
    expect(dayUse.data.schedules.map(s => s.offering)).toEqual(['dayuse']);
  });

  it("checks today's run of the schedule's own offering", async () => {
    await call('POST', { body: { ...once, offering: 'backcountry' } });
    expect(db.getMode2Run).toHaveBeenCalledWith('2026-12-16', 'backcountry');
  });

  it('keeps the offering a schedule was created for when it is edited', async () => {
    const saved = (await call('POST', { body: backcountryDaily })).data.schedule;
    const res = await call('PUT', { scheduleId: saved.scheduleId, body: { ...daily, enabled: false, updatedAt: saved.updatedAt } });
    expect(res.data.schedule.offering).toBe('backcountry');
  });

  it.each([
    ['POST', { body: { ...daily, offering: 'nope' } }],
    ['GET', { query: { offering: 'nope' } }],
  ])('%s refuses an unknown offering with 400', async (method, opts) => {
    const res = await call(method, opts);
    expect(res.status).toBe(400);
    expect(res.message).toBe('offering must be one of dayuse, backcountry');
    expect(db.putMode2Schedule).not.toHaveBeenCalled();
  });
});

describe('PUT', () => {
  const create = async body => (await call('POST', { body })).data.schedule;

  it('pauses a schedule, keeping who created it', async () => {
    const saved = await create(daily);
    Date.now.mockReturnValue(NOW + 1000);
    const res = await call('PUT', { scheduleId: saved.scheduleId, body: { ...daily, enabled: false, updatedAt: saved.updatedAt } });
    expect(res.status).toBe(200);
    expect(res.data.schedule).toMatchObject({
      enabled: false, createdAt: saved.createdAt, updatedAt: new Date(NOW + 1000).toISOString(),
    });
    expect(db.putMode2Schedule).toHaveBeenLastCalledWith(res.data.schedule, saved.updatedAt);
  });

  it('pauses today\'s once after its on time has passed and its run has started', async () => {
    const todayOnce = { ...once, date: '2026-12-16', onAt: '14:00', firstReleaseAt: '14:05' };
    const saved = await create(todayOnce);
    Date.now.mockReturnValue(Date.parse('2026-12-16T21:05:00Z')); // 14:05 local
    todayRun = { date: '2026-12-16', scheduleId: saved.scheduleId, on: { result: 'failed' } };
    const res = await call('PUT', { scheduleId: saved.scheduleId, body: { ...todayOnce, enabled: false, updatedAt: saved.updatedAt } });
    expect(res.status).toBe(200);
    expect(res.data.schedule.enabled).toBe(false);
  });

  it('still refuses moving a past once to another passed time', async () => {
    const todayOnce = { ...once, date: '2026-12-16', onAt: '14:00', firstReleaseAt: '14:05' };
    const saved = await create(todayOnce);
    Date.now.mockReturnValue(Date.parse('2026-12-16T21:05:00Z'));
    const res = await call('PUT', { scheduleId: saved.scheduleId, body: { ...todayOnce, onAt: '13:30', firstReleaseAt: '13:35', updatedAt: saved.updatedAt } });
    expect(res.status).toBe(400);
    expect(res.message).toBe('That date and on time have already passed');
  });

  it('refuses a stale updatedAt with 409', async () => {
    const saved = await create(daily);
    const res = await call('PUT', { scheduleId: saved.scheduleId, body: { ...daily, updatedAt: '2026-01-01T00:00:00.000Z' } });
    expect(res.status).toBe(409);
  });

  it('returns 409 when another save lands between the read and the write', async () => {
    const saved = await create(daily);
    db.putMode2Schedule.mockResolvedValueOnce(false);
    const res = await call('PUT', { scheduleId: saved.scheduleId, body: { ...daily, updatedAt: saved.updatedAt } });
    expect(res.status).toBe(409);
  });

  it('returns 404 for an unknown schedule', async () => {
    const res = await call('PUT', { scheduleId: 'nope', body: { ...daily, updatedAt: 'x' } });
    expect(res.status).toBe(404);
  });

  it('validates the edit like a create', async () => {
    const saved = await create(daily);
    const res = await call('PUT', { scheduleId: saved.scheduleId, body: { ...daily, stayOnMinutes: 200, updatedAt: saved.updatedAt } });
    expect(res.status).toBe(400);
  });
});

describe('DELETE', () => {
  it('deletes a schedule', async () => {
    const { scheduleId } = (await call('POST', { body: once })).data.schedule;
    expect((await call('DELETE', { scheduleId })).status).toBe(200);
    expect(store).toEqual({});
  });

  it('returns 404 for an unknown schedule', async () => {
    expect((await call('DELETE', { scheduleId: 'nope' })).status).toBe(404);
  });
});

describe('admin realtime feed', () => {
  const changed = (id, offering) => ['waitingRoom', { type: 'changed', id, data: { offering } }];

  beforeEach(() => {
    process.env.ADMIN_REALTIME_TABLE_NAME = 'AdminRealtimeTable';
    process.env.ADMIN_REALTIME_MANAGEMENT_ENDPOINT = 'https://admin-ws.example.com/ws';
    publish.mockResolvedValue({ sent: 1, failed: 0, gone: 0, expired: 0 });
  });
  afterEach(() => {
    delete process.env.ADMIN_REALTIME_TABLE_NAME;
    delete process.env.ADMIN_REALTIME_MANAGEMENT_ENDPOINT;
  });

  it("tells admin pages on create, update and delete, with the schedule's offering", async () => {
    const saved = (await call('POST', { body: { ...once, offering: 'backcountry' } })).data.schedule;
    await call('PUT', { scheduleId: saved.scheduleId, body: { ...once, enabled: false, updatedAt: saved.updatedAt } });
    await call('DELETE', { scheduleId: saved.scheduleId });
    expect(publish.mock.calls).toEqual(Array(3).fill(changed(saved.scheduleId, 'backcountry')));
  });

  it('sends nothing for a refused change', async () => {
    await call('DELETE', { scheduleId: 'nope' });
    await call('POST', { body: { ...once, batchSize: 0 } });
    expect(publish).not.toHaveBeenCalled();
  });
});
