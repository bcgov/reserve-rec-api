'use strict';

jest.mock('/opt/base', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../src/handlers/admin-realtime/publish', () => ({ publish: jest.fn() }));

const { publish } = require('../../src/handlers/admin-realtime/publish');
const { notifyWaitingRoomChanged } = require('../../src/handlers/waiting-room/utils/notify-admin');

const change = { offering: 'dayuse', id: 'QUEUE#MODE2#global#1#2026-12-17' };

beforeEach(() => {
  jest.clearAllMocks();
  process.env.ADMIN_REALTIME_TABLE_NAME = 'AdminRealtimeTable';
  process.env.ADMIN_REALTIME_MANAGEMENT_ENDPOINT = 'https://abc.execute-api.ca-central-1.amazonaws.com/ws';
});

afterEach(() => {
  delete process.env.ADMIN_REALTIME_TABLE_NAME;
  delete process.env.ADMIN_REALTIME_MANAGEMENT_ENDPOINT;
});

it('publishes a changed event with the offering', async () => {
  await notifyWaitingRoomChanged(change);
  expect(publish).toHaveBeenCalledWith('waitingRoom', { type: 'changed', id: change.id, data: { offering: 'dayuse' } });
});

it.each(['ADMIN_REALTIME_TABLE_NAME', 'ADMIN_REALTIME_MANAGEMENT_ENDPOINT'])('sends nothing without %s', async (name) => {
  delete process.env[name];
  await notifyWaitingRoomChanged(change);
  expect(publish).not.toHaveBeenCalled();
});

it('resolves when publish throws', async () => {
  publish.mockRejectedValue(Object.assign(new Error('table gone'), { name: 'ResourceNotFoundException' }));
  await expect(notifyWaitingRoomChanged(change)).resolves.toBeUndefined();
});
