'use strict';

jest.mock('/opt/base', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
  Exception: class Exception extends Error {
    constructor(msg, opts = {}) {
      super(msg);
      this.code = opts.code;
    }
  },
}));

jest.mock('../../src/handlers/waiting-room/utils/dynamodb', () => ({
  getActiveMode2QueueId: jest.fn(),
  getQueueMeta: jest.fn(),
  listMode2Schedules: jest.fn(),
  getMode2Run: jest.fn(),
  recordMode2Run: jest.fn(),
}));

jest.mock('../../src/handlers/waiting-room/utils/mode2', () => ({
  ...jest.requireActual('../../src/handlers/waiting-room/utils/mode2'),
  activateMode2: jest.fn(),
  deactivateMode2: jest.fn(),
}));

jest.mock('../../src/handlers/admin-realtime/publish', () => ({ publish: jest.fn() }));

const db = require('../../src/handlers/waiting-room/utils/dynamodb');
const { publish } = require('../../src/handlers/admin-realtime/publish');
const { activateMode2, deactivateMode2 } = require('../../src/handlers/waiting-room/utils/mode2');
const { handler } = require('../../src/handlers/waiting-room/admin/mode2-scheduler');

const MIN = 60 * 1000;
const QUEUE_ID = 'QUEUE#MODE2#global#1#2026-12-17-065500';
const BC_QUEUE_ID = 'QUEUE#MODE2#backcountry#1#2026-12-17-065500';

const daily = {
  scheduleId: 'daily-1',
  kind: 'daily',
  startDate: '2026-12-01',
  endDate: null,
  skipDates: [],
  onAt: '06:55',
  firstReleaseAt: '07:01',
  stayOnMinutes: 60,
  batchSize: 100,
  releaseIntervalSeconds: 120,
  releaseMode: 'auto',
  enabled: true,
};

// Day use's run items, pointer and schedules; `bc` holds backcountry's. METAs are shared, as in the table.
let runs;
let pointer;
let schedules;
let bc;
let metas;
let emitted;
const isBc = off => off === 'backcountry';

const at = iso => Date.now.mockReturnValue(Date.parse(iso));
const failedRunLines = () => emitted.filter(line => line.includes('"FailedRun"'));

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Date, 'now');
  emitted = [];
  jest.spyOn(process.stdout, 'write').mockImplementation(line => { emitted.push(line); return true; });

  // A small table: the run items, the pointer and the queue METAs the scheduler reads and writes.
  runs = {};
  pointer = null;
  schedules = [daily];
  bc = { runs: {}, pointer: null, schedules: [] };
  metas = {};
  db.getActiveMode2QueueId.mockImplementation(async off => (isBc(off) ? bc.pointer : pointer));
  db.getQueueMeta.mockImplementation(async id => metas[id] ?? null);
  db.getMode2Run.mockImplementation(async (date, off) => (isBc(off) ? bc.runs : runs)[date] ?? null);
  db.recordMode2Run.mockImplementation(async (date, step, outcome, ids, off) => {
    const table = isBc(off) ? bc.runs : runs;
    table[date] = { ...table[date], date, ...ids, [step]: outcome };
  });
  db.listMode2Schedules.mockImplementation(async off => (isBc(off) ? bc.schedules : schedules));

  activateMode2.mockImplementation(async (settings) => {
    const queueId = isBc(settings.offering) ? BC_QUEUE_ID : QUEUE_ID;
    if (isBc(settings.offering)) bc.pointer = queueId; else pointer = queueId;
    metas[queueId] = { pk: queueId, queueStatus: 'releasing', ...settings };
    return { queueId, functionNames: ['viewer'], publishedAt: 0 };
  });
  deactivateMode2.mockImplementation(async (off) => {
    const queueId = isBc(off) ? bc.pointer : pointer;
    metas[queueId].queueStatus = 'closed';
    if (isBc(off)) bc.pointer = null; else pointer = null;
    return { queueId, functionNames: ['viewer'], publishedAt: 0 };
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

const turnedOnByHand = (extra = {}) => {
  pointer = QUEUE_ID;
  metas[QUEUE_ID] = { pk: QUEUE_ID, queueStatus: 'releasing', createdAt: Date.parse('2026-12-17T13:00:00Z') / 1000, ...extra };
};

describe('turning off', () => {
  beforeEach(() => { schedules = []; });

  it('turns off a manual run once its autoOffAt passes, without a run item', async () => {
    turnedOnByHand({ autoOffAt: '2026-12-17T14:00:00.000Z' });
    at('2026-12-17T13:59:30Z');
    await handler();
    expect(deactivateMode2).not.toHaveBeenCalled();

    at('2026-12-17T14:00:10Z');
    await handler();
    expect(deactivateMode2).toHaveBeenCalledTimes(1);
    expect(db.recordMode2Run).not.toHaveBeenCalled();
  });

  const scheduledOnToday = () => {
    runs['2026-12-17'] = { date: '2026-12-17', scheduleId: 'daily-1', queueId: QUEUE_ID, on: { result: 'ok' } };
  };

  it('records the off of a scheduled run, even after it was re-activated by hand without a scheduleId', async () => {
    scheduledOnToday();
    turnedOnByHand({ autoOffAt: '2026-12-17T15:01:00.000Z' });
    at('2026-12-17T15:01:20Z');
    await handler();
    expect(runs['2026-12-17']).toMatchObject({ scheduleId: 'daily-1', queueId: QUEUE_ID, off: { result: 'ok' } });
  });

  it('retries an off that failed partway, leaving the pointer on a closed queue, and alerts after 15 minutes', async () => {
    scheduledOnToday();
    turnedOnByHand({ autoOffAt: '2026-12-17T14:00:00.000Z' });
    deactivateMode2.mockImplementation(async () => {
      metas[pointer].queueStatus = 'closed';
      throw new Error('CloudFront throttled');
    });

    at('2026-12-17T14:00:10Z');
    await handler();
    expect(metas[QUEUE_ID].queueStatus).toBe('closed');
    expect(pointer).toBe(QUEUE_ID);

    at('2026-12-17T14:15:10Z');
    await handler();
    expect(deactivateMode2).toHaveBeenCalledTimes(2);
    expect(failedRunLines()).toHaveLength(1);

    deactivateMode2.mockImplementation(async () => { pointer = null; });
    at('2026-12-17T14:16:10Z');
    await handler();
    expect(deactivateMode2).toHaveBeenCalledTimes(3);
    expect(runs['2026-12-17'].off.result).toBe('ok');
  });

  it('turns off a queue with no autoOffAt 180 minutes after it was created', async () => {
    turnedOnByHand();
    at('2026-12-17T15:59:30Z');
    await handler();
    expect(deactivateMode2).not.toHaveBeenCalled();

    at('2026-12-17T16:00:10Z');
    await handler();
    expect(deactivateMode2).toHaveBeenCalledTimes(1);
  });

  it('retries a failed off every run, and alerts only once it has failed for 15 minutes', async () => {
    scheduledOnToday();
    turnedOnByHand({ autoOffAt: '2026-12-17T14:00:00.000Z', scheduleId: 'daily-1' });
    deactivateMode2.mockRejectedValue(new Error('CloudFront throttled'));

    at('2026-12-17T14:00:10Z');
    await handler();
    expect(runs['2026-12-17'].off).toMatchObject({ result: 'failed', message: 'CloudFront throttled' });
    expect(failedRunLines()).toHaveLength(0);

    at('2026-12-17T14:15:10Z');
    await handler();
    expect(failedRunLines()).toHaveLength(1);
    expect(JSON.parse(failedRunLines()[0])._aws.CloudWatchMetrics[0].Metrics).toEqual([{ Name: 'FailedRun', Unit: 'Count' }]);

    deactivateMode2.mockResolvedValue({});
    at('2026-12-17T14:16:10Z');
    await handler();
    expect(deactivateMode2).toHaveBeenCalledTimes(3);
    expect(runs['2026-12-17'].off.result).toBe('ok');
  });
});

describe('turning on', () => {
  it('waits until onAt, then turns on with the schedule settings and an end time after the first release', async () => {
    at('2026-12-17T13:54:50Z'); // 06:54:50 local
    await handler();
    expect(activateMode2).not.toHaveBeenCalled();

    at('2026-12-17T13:55:20Z');
    await handler();
    expect(activateMode2).toHaveBeenCalledWith({
      offering: 'dayuse',
      batchSize: 100,
      releaseIntervalSeconds: 120,
      releaseMode: 'auto',
      firstReleaseAt: '2026-12-17T14:01:00.000Z',
      autoOffAt: '2026-12-17T15:01:00.000Z',
      scheduleId: 'daily-1',
    });
    expect(runs['2026-12-17']).toMatchObject({ scheduleId: 'daily-1', queueId: QUEUE_ID, on: { result: 'ok' } });
  });

  it('switches once across two runs in the same minute', async () => {
    at('2026-12-17T13:55:05Z');
    await handler();
    at('2026-12-17T13:55:50Z');
    await handler();
    expect(activateMode2).toHaveBeenCalledTimes(1);
  });

  it('does not turn Mode 2 back on after a manual Deactivate later that day', async () => {
    at('2026-12-17T13:55:05Z');
    await handler();
    await deactivateMode2();
    at('2026-12-17T14:10:00Z');
    await handler();
    expect(activateMode2).toHaveBeenCalledTimes(1);
  });

  it('leaves a Mode 2 turned on by hand alone and records the skip', async () => {
    turnedOnByHand({ autoOffAt: '2026-12-17T16:00:00.000Z' });
    at('2026-12-17T13:55:20Z');
    await handler();
    expect(activateMode2).not.toHaveBeenCalled();
    expect(runs['2026-12-17'].on).toMatchObject({ result: 'skipped', message: 'Already on' });
  });

  it('retries a failed on, and the retry after the first release time releases at once', async () => {
    activateMode2.mockRejectedValueOnce(new Error('CloudFront throttled'));
    at('2026-12-17T13:55:20Z');
    await handler();
    expect(runs['2026-12-17'].on).toMatchObject({ result: 'failed', message: 'CloudFront throttled' });

    at('2026-12-17T14:02:00Z'); // after the 07:01 first release
    await handler();
    expect(activateMode2).toHaveBeenCalledTimes(2);
    expect(activateMode2.mock.calls[1][0]).toMatchObject({ firstReleaseAt: undefined, autoOffAt: '2026-12-17T15:01:00.000Z' });
    expect(runs['2026-12-17'].on.result).toBe('ok');
  });

  it('stops retrying when the 15-minute window closes, and alerts once', async () => {
    activateMode2.mockRejectedValue(new Error('CloudFront throttled'));
    at('2026-12-17T13:55:20Z');
    await handler();
    at('2026-12-17T14:09:50Z');
    await handler();
    expect(failedRunLines()).toHaveLength(0);

    at('2026-12-17T14:10:30Z');
    await handler();
    at('2026-12-17T14:11:30Z');
    await handler();
    expect(activateMode2).toHaveBeenCalledTimes(2);
    expect(failedRunLines()).toHaveLength(1);
  });

  it('does not turn on a late retry within 2 minutes of the end time', async () => {
    schedules = [{ ...daily, releaseMode: 'manual', firstReleaseAt: undefined, stayOnMinutes: 15 }];
    activateMode2.mockRejectedValueOnce(new Error('CloudFront throttled'));
    at('2026-12-17T13:55:20Z');
    await handler();

    at('2026-12-17T14:08:30Z'); // 06:55 + 15 min ends at 07:10
    await handler();
    expect(activateMode2).toHaveBeenCalledTimes(1);
    expect(runs['2026-12-17'].on).toMatchObject({ result: 'failed', message: 'Too close to its end time to turn on' });
  });

  it('does nothing on a skip date', async () => {
    schedules = [{ ...daily, skipDates: ['2026-12-17'] }];
    at('2026-12-17T13:56:00Z');
    await handler();
    expect(activateMode2).not.toHaveBeenCalled();
  });

  it('uses a once over the daily on its date, but not a paused once', async () => {
    const once = { ...daily, scheduleId: 'once-1', kind: 'once', date: '2026-12-17', onAt: '07:30', firstReleaseAt: '07:40' };
    schedules = [daily, once];
    at('2026-12-17T14:31:00Z');
    await handler();
    expect(activateMode2.mock.calls[0][0].scheduleId).toBe('once-1');

    runs = {};
    pointer = null;
    activateMode2.mockClear();
    schedules = [daily, { ...once, enabled: false }];
    at('2026-12-17T13:56:00Z');
    await handler();
    expect(activateMode2.mock.calls[0][0].scheduleId).toBe('daily-1');
  });

  it.each([
    ['January', '2027-01-14'],
    ['July', '2027-07-14'],
  ])('reads schedule times as UTC-7 in %s', async (_month, date) => {
    schedules = [{ ...daily, startDate: '2026-12-01' }];
    at(`${date}T13:54:50Z`);
    await handler();
    expect(activateMode2).not.toHaveBeenCalled();

    at(`${date}T13:55:10Z`);
    await handler();
    expect(activateMode2.mock.calls[0][0].firstReleaseAt).toBe(`${date}T14:01:00.000Z`);
  });

  it('turns off a run past its end time before turning on the day\'s schedule', async () => {
    turnedOnByHand({ autoOffAt: '2026-12-17T13:55:00.000Z' });
    at('2026-12-17T13:55:20Z');
    await handler();
    expect(deactivateMode2.mock.invocationCallOrder[0]).toBeLessThan(activateMode2.mock.invocationCallOrder[0]);
    expect(runs['2026-12-17'].on.result).toBe('ok');
  });
});

describe('each offering', () => {
  const bcDaily = { ...daily, scheduleId: 'bc-daily-1' };

  it("turns each offering on from its own schedule and records its own run", async () => {
    bc.schedules = [bcDaily];
    at('2026-12-17T13:55:20Z');
    await handler();
    expect(activateMode2.mock.calls.map(([settings]) => [settings.offering, settings.scheduleId]))
      .toEqual([['dayuse', 'daily-1'], ['backcountry', 'bc-daily-1']]);
    expect(runs['2026-12-17']).toMatchObject({ scheduleId: 'daily-1', queueId: QUEUE_ID, on: { result: 'ok' } });
    expect(bc.runs['2026-12-17']).toMatchObject({ scheduleId: 'bc-daily-1', queueId: BC_QUEUE_ID, on: { result: 'ok' } });
  });

  it('turns off only the offering whose end time has passed', async () => {
    schedules = [];
    turnedOnByHand({ autoOffAt: '2026-12-17T14:00:00.000Z' });
    bc.pointer = BC_QUEUE_ID;
    metas[BC_QUEUE_ID] = { pk: BC_QUEUE_ID, queueStatus: 'releasing', autoOffAt: '2026-12-17T15:00:00.000Z' };
    at('2026-12-17T14:00:10Z');
    await handler();
    expect(deactivateMode2.mock.calls).toEqual([['dayuse']]);
    expect(bc.pointer).toBe(BC_QUEUE_ID);
  });

  it('still runs the other offering when one fails, then fails the run', async () => {
    bc.schedules = [bcDaily];
    db.getActiveMode2QueueId.mockImplementation(async off => {
      if (!isBc(off)) throw new Error('throttled');
      return bc.pointer;
    });
    at('2026-12-17T13:55:20Z');
    await expect(handler()).rejects.toThrow('throttled');
    expect(activateMode2.mock.calls.map(([settings]) => settings.offering)).toEqual(['backcountry']);
    expect(bc.runs['2026-12-17'].on.result).toBe('ok');
  });
});

// activateMode2 and deactivateMode2 publish their own change (tested with the toggle), and are mocked here.
describe('admin realtime feed', () => {
  const changed = ['waitingRoom', { type: 'changed', id: 'daily-1', data: { offering: 'dayuse' } }];

  beforeEach(() => {
    process.env.ADMIN_REALTIME_TABLE_NAME = 'AdminRealtimeTable';
    process.env.ADMIN_REALTIME_MANAGEMENT_ENDPOINT = 'https://admin-ws.example.com/ws';
    publish.mockResolvedValue({ sent: 1, failed: 0, gone: 0, expired: 0 });
  });
  afterEach(() => {
    delete process.env.ADMIN_REALTIME_TABLE_NAME;
    delete process.env.ADMIN_REALTIME_MANAGEMENT_ENDPOINT;
  });

  it('adds nothing of its own to a successful on', async () => {
    at('2026-12-17T13:55:20Z');
    await handler();
    expect(activateMode2).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
  });

  it('tells admin pages when a scheduled on is skipped', async () => {
    turnedOnByHand({ autoOffAt: '2026-12-17T16:00:00.000Z' });
    at('2026-12-17T13:55:20Z');
    await handler();
    expect(publish.mock.calls).toEqual([changed]);
  });

  it('tells admin pages when a scheduled on fails', async () => {
    activateMode2.mockRejectedValueOnce(new Error('CloudFront throttled'));
    at('2026-12-17T13:55:20Z');
    await handler();
    expect(publish.mock.calls).toEqual([changed]);
  });

  it('tells admin pages when a scheduled on is too close to its end time', async () => {
    schedules = [{ ...daily, releaseMode: 'manual', firstReleaseAt: undefined, stayOnMinutes: 15 }];
    at('2026-12-17T14:08:30Z');
    await handler();
    expect(activateMode2).not.toHaveBeenCalled();
    expect(publish.mock.calls).toEqual([changed]);
  });
});
