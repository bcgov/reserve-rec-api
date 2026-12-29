'use strict';

// ─── Shared mocks ─────────────────────────────────────────────────────────────

jest.mock('/opt/base', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
  redactEvent: jest.requireActual('../../src/layers/base/base').redactEvent,
}));

jest.mock('../../src/handlers/waiting-room/utils/dynamodb', () => ({
  getQueueEntry: jest.fn(),
  setConnectionId: jest.fn(),
  putConnectionRecord: jest.fn(),
  getConnectionRecord: jest.fn(),
  deleteConnectionRecord: jest.fn(),
  setDisconnectedAt: jest.fn(),
}));

// ─── $connect tests ──────────────────────────────────────────────────────────

describe('WebSocket $connect handler', () => {
  let connectHandler;
  let db;

  beforeEach(() => {
    jest.resetModules();

    jest.mock('/opt/base', () => ({
      logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
      redactEvent: jest.requireActual('../../src/layers/base/base').redactEvent,
    }));
    jest.mock('../../src/handlers/waiting-room/utils/dynamodb', () => ({
      getQueueEntry: jest.fn(),
      setConnectionId: jest.fn(),
      putConnectionRecord: jest.fn(),
      getConnectionRecord: jest.fn(),
      deleteConnectionRecord: jest.fn(),
      setDisconnectedAt: jest.fn(),
    }));

    db = require('../../src/handlers/waiting-room/utils/dynamodb');
    connectHandler = require('../../src/handlers/waiting-room/websocket/connect');
  });

  const makeConnectEvent = (overrides = {}) => ({
    requestContext: {
      connectionId: 'conn-abc123',
      authorizer: {
        userId: 'user-sub-456',
        queueId: 'QUEUE#golden-ears#camping#standard#2025-06-15',
      },
      ...overrides.requestContext,
    },
  });

  it('does not write the connection token or cookies to its debug log', async () => {
    const { logger } = require('/opt/base');
    db.getQueueEntry.mockResolvedValue(null);
    await connectHandler.handler({
      ...makeConnectEvent(),
      headers: { Cookie: 'bcparks-admission=admission.secret' },
      queryStringParameters: { token: 'ws.token.secret', queueId: 'QUEUE#x' },
    });
    const logged = JSON.stringify(logger.debug.mock.calls);
    expect(logged).toContain('QUEUE#x');
    expect(logged).not.toContain('ws.token.secret');
    expect(logged).not.toContain('admission.secret');
  });

  const waitingEntry = {
    pk: 'QUEUE#golden-ears#camping#standard#2025-06-15',
    sk: 'ENTRY#user-sub-456',
    userId: 'user-sub-456',
    status: 'waiting',
    connectionId: null,
  };

  it('returns 200 on successful connect', async () => {
    db.getQueueEntry.mockResolvedValue(waitingEntry);
    db.setConnectionId.mockResolvedValue();
    db.putConnectionRecord.mockResolvedValue();

    const result = await connectHandler.handler(makeConnectEvent());
    expect(result.statusCode).toBe(200);
    expect(db.setConnectionId).toHaveBeenCalledWith(
      'QUEUE#golden-ears#camping#standard#2025-06-15',
      'user-sub-456',
      'conn-abc123',
      null,
    );
    expect(db.putConnectionRecord).toHaveBeenCalledWith(
      'conn-abc123',
      'QUEUE#golden-ears#camping#standard#2025-06-15',
      'user-sub-456',
    );
  });

  it('returns 400 if connectionId is missing', async () => {
    const event = { requestContext: { authorizer: { userId: 'sub', queueId: 'QUEUE#x' } } };
    const result = await connectHandler.handler(event);
    expect(result.statusCode).toBe(400);
  });

  it('returns 400 if userId is missing from authorizer context', async () => {
    const event = { requestContext: { connectionId: 'conn-1', authorizer: { queueId: 'QUEUE#x' } } };
    const result = await connectHandler.handler(event);
    expect(result.statusCode).toBe(400);
  });

  it('returns 403 if no queue entry found', async () => {
    db.getQueueEntry.mockResolvedValue(null);
    const result = await connectHandler.handler(makeConnectEvent());
    expect(result.statusCode).toBe(403);
  });

  it('returns 403 if entry status is not active', async () => {
    db.getQueueEntry.mockResolvedValue({ ...waitingEntry, status: 'expired' });
    const result = await connectHandler.handler(makeConnectEvent());
    expect(result.statusCode).toBe(403);
  });

  it('allows reconnect for admitted entry', async () => {
    db.getQueueEntry.mockResolvedValue({ ...waitingEntry, status: 'admitted' });
    db.setConnectionId.mockResolvedValue();
    db.putConnectionRecord.mockResolvedValue();

    const result = await connectHandler.handler(makeConnectEvent());
    expect(result.statusCode).toBe(200);
  });

  it('attempts to disconnect previous connection when different connectionId exists', async () => {
    const mockDelete = jest.fn().mockResolvedValue({});
    jest.mock('@aws-sdk/client-apigatewaymanagementapi', () => ({
      ApiGatewayManagementApiClient: jest.fn(() => ({ send: mockDelete })),
      DeleteConnectionCommand: jest.fn(args => args),
    }));

    process.env.WEBSOCKET_MANAGEMENT_ENDPOINT = 'https://example.execute-api.ca-central-1.amazonaws.com/prod';

    db.getQueueEntry.mockResolvedValue({
      ...waitingEntry,
      connectionId: 'old-conn-999',
    });
    db.setConnectionId.mockResolvedValue();
    db.putConnectionRecord.mockResolvedValue();

    // Re-require after env set
    delete require.cache[require.resolve('../../src/handlers/waiting-room/websocket/connect')];
    const freshConnect = require('../../src/handlers/waiting-room/websocket/connect');

    const result = await freshConnect.handler(makeConnectEvent());
    expect(result.statusCode).toBe(200);
    // Connection record and setConnectionId should still be called
    expect(db.setConnectionId).toHaveBeenCalled();
    expect(db.putConnectionRecord).toHaveBeenCalled();

    delete process.env.WEBSOCKET_MANAGEMENT_ENDPOINT;
  });
});

// ─── $disconnect tests ────────────────────────────────────────────────────────

describe('WebSocket $disconnect handler', () => {
  let disconnectHandler;
  let db;

  beforeEach(() => {
    jest.resetModules();

    jest.mock('/opt/base', () => ({
      logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
      redactEvent: jest.requireActual('../../src/layers/base/base').redactEvent,
    }));
    jest.mock('../../src/handlers/waiting-room/utils/dynamodb', () => ({
      getQueueEntry: jest.fn(),
      setConnectionId: jest.fn(),
      putConnectionRecord: jest.fn(),
      getConnectionRecord: jest.fn(),
      deleteConnectionRecord: jest.fn(),
      setDisconnectedAt: jest.fn(),
    }));

    db = require('../../src/handlers/waiting-room/utils/dynamodb');
    disconnectHandler = require('../../src/handlers/waiting-room/websocket/disconnect');
  });

  const makeDisconnectEvent = (connectionId = 'conn-abc123') => ({
    requestContext: { connectionId },
  });

  it('sets disconnectedAt and deletes connection record on disconnect', async () => {
    db.getConnectionRecord.mockResolvedValue({
      queueId: 'QUEUE#golden-ears#camping#standard#2025-06-15',
      userId: 'user-sub-456',
    });
    db.setDisconnectedAt.mockResolvedValue();
    db.deleteConnectionRecord.mockResolvedValue();

    const result = await disconnectHandler.handler(makeDisconnectEvent());
    expect(result.statusCode).toBe(200);
    expect(db.setDisconnectedAt).toHaveBeenCalledWith(
      'QUEUE#golden-ears#camping#standard#2025-06-15',
      'user-sub-456',
      'conn-abc123',
    );
    expect(db.deleteConnectionRecord).toHaveBeenCalledWith('conn-abc123');
  });

  it('still deletes the connection record when the entry has a newer connection', async () => {
    db.getConnectionRecord.mockResolvedValue({ queueId: 'QUEUE#q', userId: 'user-sub-456' });
    db.setDisconnectedAt.mockResolvedValue(false);
    db.deleteConnectionRecord.mockResolvedValue();

    const result = await disconnectHandler.handler(makeDisconnectEvent('conn-old'));
    expect(result.statusCode).toBe(200);
    expect(db.deleteConnectionRecord).toHaveBeenCalledWith('conn-old');
  });

  it('returns 200 if no connectionId in event (graceful)', async () => {
    const result = await disconnectHandler.handler({ requestContext: {} });
    expect(result.statusCode).toBe(200);
    expect(db.setDisconnectedAt).not.toHaveBeenCalled();
  });

  it('returns 200 if no connection record found (already cleaned up)', async () => {
    db.getConnectionRecord.mockResolvedValue(null);
    const result = await disconnectHandler.handler(makeDisconnectEvent());
    expect(result.statusCode).toBe(200);
    expect(db.setDisconnectedAt).not.toHaveBeenCalled();
    expect(db.deleteConnectionRecord).not.toHaveBeenCalled();
  });
});

// ─── $default tests ───────────────────────────────────────────────────────────

describe('WebSocket $default handler', () => {
  let defaultHandler;

  beforeEach(() => {
    jest.resetModules();
    jest.mock('/opt/base', () => ({
      logger: { info: jest.fn(), debug: jest.fn() },
      redactEvent: jest.requireActual('../../src/layers/base/base').redactEvent,
    }));
    defaultHandler = require('../../src/handlers/waiting-room/websocket/default');
  });

  it('returns 200 for any message', async () => {
    const result = await defaultHandler.handler({ requestContext: { connectionId: 'c1' }, body: '{"action":"ping"}' });
    expect(result.statusCode).toBe(200);
  });
});
