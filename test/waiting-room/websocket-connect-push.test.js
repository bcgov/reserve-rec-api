'use strict';

const mockWsSend = jest.fn();
jest.mock('@aws-sdk/client-apigatewaymanagementapi', () => ({
  ...jest.requireActual('@aws-sdk/client-apigatewaymanagementapi'),
  ApiGatewayManagementApiClient: jest.fn(() => ({ send: mockWsSend })),
}));
jest.mock('../../src/handlers/waiting-room/utils/dynamodb', () => ({
  getQueueEntry: jest.fn(),
  setConnectionId: jest.fn(),
  putConnectionRecord: jest.fn(),
}));

const db = require('../../src/handlers/waiting-room/utils/dynamodb');
const { handler } = require('../../src/handlers/waiting-room/websocket/connect');

const queueId = 'QUEUE#bcparks_7#dayuse#1#2026-07-01';
const connect = (query) => ({
  requestContext: { connectionId: 'conn-new', authorizer: { userId: 'sub-1', queueId } },
  ...(query && { queryStringParameters: query }),
});
const sentTo = () => mockWsSend.mock.calls.map(([cmd]) => [cmd.constructor.name, cmd.input.ConnectionId]);
const postedData = (i) => JSON.parse(Buffer.from(mockWsSend.mock.calls[i][0].input.Data).toString());

describe('WebSocket $connect replaces an earlier session', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.WEBSOCKET_MANAGEMENT_ENDPOINT = 'https://ws.example.com/api';
    mockWsSend.mockResolvedValue({});
  });
  afterEach(() => delete process.env.WEBSOCKET_MANAGEMENT_ENDPOINT);

  it('tells the old connection it was replaced, then closes it', async () => {
    db.getQueueEntry.mockResolvedValue({ status: 'waiting', connectionId: 'conn-old' });

    expect(await handler(connect())).toEqual({ statusCode: 200 });

    expect(sentTo()).toEqual([['PostToConnectionCommand', 'conn-old'], ['DeleteConnectionCommand', 'conn-old']]);
    expect(postedData(0)).toEqual({ type: 'sessionReplaced' });
    expect(db.setConnectionId).toHaveBeenCalledWith(queueId, 'sub-1', 'conn-new', null);
  });

  it('still closes the old connection when it is already gone', async () => {
    db.getQueueEntry.mockResolvedValue({ status: 'waiting', connectionId: 'conn-old' });
    mockWsSend.mockRejectedValueOnce(Object.assign(new Error('gone'), { name: 'GoneException' }));

    expect(await handler(connect())).toEqual({ statusCode: 200 });
    expect(sentTo()).toEqual([['PostToConnectionCommand', 'conn-old'], ['DeleteConnectionCommand', 'conn-old']]);
  });

  it('sends nothing to an admitted user on its new connection', async () => {
    db.getQueueEntry.mockResolvedValue({ status: 'admitted' });
    expect(await handler(connect())).toEqual({ statusCode: 200 });
    expect(mockWsSend).not.toHaveBeenCalled();
  });

  it("stores the client's tab id with the connection", async () => {
    db.getQueueEntry.mockResolvedValue({ status: 'waiting' });
    await handler(connect({ token: 't', queueId, tab: 'tab-A1' }));
    expect(db.setConnectionId).toHaveBeenCalledWith(queueId, 'sub-1', 'conn-new', 'tab-A1');
  });

  it('stores no tab id when the one sent is malformed', async () => {
    db.getQueueEntry.mockResolvedValue({ status: 'waiting' });
    await handler(connect({ tab: 'tab#1' }));
    expect(db.setConnectionId).toHaveBeenCalledWith(queueId, 'sub-1', 'conn-new', null);
  });

  it('returns 500 when the connection record cannot be written', async () => {
    db.getQueueEntry.mockResolvedValue({ status: 'waiting' });
    db.putConnectionRecord.mockRejectedValueOnce(new Error('throttled'));
    expect(await handler(connect())).toEqual({ statusCode: 500 });
    expect(db.setConnectionId).not.toHaveBeenCalled();
  });
});
