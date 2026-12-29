'use strict';

const { memoryDynamo } = require('../helpers/memoryDynamo');

let mockDb;
jest.mock('@aws-sdk/client-dynamodb', () => ({
  ...jest.requireActual('@aws-sdk/client-dynamodb'),
  DynamoDBClient: jest.fn(() => ({ send: (cmd) => mockDb.send(cmd) })),
}));

const mockAdminGetUser = jest.fn();
jest.mock('/opt/cognito', () => ({ adminGetUser: (...args) => mockAdminGetUser(...args) }));

const { handler: putHandler } = require('../../src/handlers/featureFlags/PUT/admin');
const { handler: adminGet } = require('../../src/handlers/featureFlags/GET/admin');
const { handler: publicGet } = require('../../src/handlers/featureFlags/GET/public');

const REF = 'reference-data';
const superadmin = { principalId: 'sub-boss', permissions: JSON.stringify({ superadmin: 'superadmin' }) };
const superadminRole = { principalId: 'sub-root', role: 'superadmin', permissions: JSON.stringify({ superadmin: 'superadmin' }) };
const hqAdmin = { principalId: 'sub-hq', role: 'hqAdmin', permissions: JSON.stringify({ superadmin: 'superadmin' }) };
const staff = { principalId: 'sub-staff', permissions: JSON.stringify({ bcparks_7: 'staff' }) };
const put = (body, authorizer = superadmin) => ({ httpMethod: 'PUT', body: JSON.stringify(body), requestContext: { authorizer } });
const data = (res) => JSON.parse(res.body).data;

beforeEach(() => {
  mockDb = memoryDynamo();
  mockAdminGetUser.mockReset();
  process.env.ADMIN_USER_POOL_ID = 'ca-central-1_pool';
});

afterAll(() => {
  delete process.env.ADMIN_USER_POOL_ID;
});

describe('PUT /feature-flags', () => {
  it('answers CORS preflight', async () => {
    expect((await putHandler({ httpMethod: 'OPTIONS' }, {})).statusCode).toBe(200);
  });

  it('stores the new flags and bumps the version', async () => {
    mockDb.put(REF, { pk: 'config', sk: 'featureFlags', flags: { enablePayments: true }, version: 4 });

    const res = await putHandler(put({ flags: { enablePayments: false, waitingRoom: true } }), {});

    expect(res.statusCode).toBe(200);
    expect(data(res)).toMatchObject({ flags: { enablePayments: false, waitingRoom: true }, version: 5 });
    expect(mockDb.get(REF, 'config', 'featureFlags')).toMatchObject({ flags: { enablePayments: false, waitingRoom: true }, version: 5 });
  });

  it('writes the audit entry under the caller, with their role and the old and new flags', async () => {
    mockDb.put(REF, { pk: 'config', sk: 'featureFlags', flags: { enablePayments: true }, version: 1 });
    await putHandler(put({ flags: { enablePayments: false } }, superadminRole), {});

    const [entry] = mockDb.all('audit');
    expect(entry).toMatchObject({
      pk: 'sub-root', gsipk: 'entity::featureFlags', operation: 'FEATURE_FLAGS_UPDATE',
      metadata: { userId: 'sub-root', role: 'superadmin', previousFlags: { enablePayments: true }, newFlags: { enablePayments: false } },
    });
  });

  describe('last updated by (#529)', () => {
    const named = { ...superadmin, userId: 'sub-boss', username: 'AzureIDIR_abc123' };
    const metadata = () => mockDb.get(REF, 'config', 'featureFlags').metadata;

    it('records the caller\'s sub and email', async () => {
      mockAdminGetUser.mockResolvedValue({ UserAttributes: [{ Name: 'sub', Value: 'sub-boss' }, { Name: 'email', Value: 'pat@gov.bc.ca' }] });

      const res = await putHandler(put({ flags: { enablePayments: true } }, named), {});

      expect(mockAdminGetUser).toHaveBeenCalledWith('ca-central-1_pool', 'AzureIDIR_abc123');
      expect(metadata()).toMatchObject({ updatedBy: 'sub-boss', updatedByUsername: 'pat@gov.bc.ca' });
      expect(data(res).metadata).toMatchObject({ updatedBy: 'sub-boss', updatedByUsername: 'pat@gov.bc.ca' });
    });

    it('falls back to the username when the user has no email', async () => {
      mockAdminGetUser.mockResolvedValue({ UserAttributes: [{ Name: 'sub', Value: 'sub-boss' }] });
      await putHandler(put({ flags: { enablePayments: true } }, named), {});
      expect(metadata()).toMatchObject({ updatedBy: 'sub-boss', updatedByUsername: 'AzureIDIR_abc123' });
    });

    it('still saves, under the username, when the lookup fails', async () => {
      mockAdminGetUser.mockRejectedValue(new Error('Failed to get user'));
      const res = await putHandler(put({ flags: { enablePayments: true } }, named), {});
      expect(res.statusCode).toBe(200);
      expect(metadata()).toMatchObject({ updatedBy: 'sub-boss', updatedByUsername: 'AzureIDIR_abc123' });
    });

    it('skips the lookup when no user pool is configured', async () => {
      delete process.env.ADMIN_USER_POOL_ID;
      await putHandler(put({ flags: { enablePayments: true } }, named), {});
      expect(mockAdminGetUser).not.toHaveBeenCalled();
      expect(metadata()).toMatchObject({ updatedBy: 'sub-boss', updatedByUsername: 'AzureIDIR_abc123' });
    });

    it('uses the sub when the authorizer passes no username', async () => {
      await putHandler(put({ flags: { enablePayments: true } }), {});
      expect(mockAdminGetUser).not.toHaveBeenCalled();
      expect(metadata()).toMatchObject({ updatedBy: 'sub-boss', updatedByUsername: 'sub-boss' });
    });

    it('does not look the user up when the request is refused', async () => {
      const res = await putHandler(put({ flags: { enablePayments: true } }, { ...staff, username: 'someone' }), {});
      expect(res.statusCode).toBe(403);
      expect(mockAdminGetUser).not.toHaveBeenCalled();
    });
  });

  describe('the payment flag', () => {
    const stored = (enablePayments) => mockDb.put(REF, { pk: 'config', sk: 'featureFlags', flags: { enablePayments }, version: 2 });

    it('lets HQ Admin save other flags when enablePayments matches the stored value', async () => {
      stored(false);
      const res = await putHandler(put({ flags: { enablePayments: false, waitingRoom: true } }, hqAdmin), {});
      expect(res.statusCode).toBe(200);
      expect(mockDb.get(REF, 'config', 'featureFlags').flags).toEqual({ enablePayments: false, waitingRoom: true });
    });

    it('compares HQ Admin against payments on when no flags record exists', async () => {
      expect((await putHandler(put({ flags: { enablePayments: true } }, hqAdmin), {})).statusCode).toBe(200);
    });

    it.each([
      ['changes it', { enablePayments: true }],
      ['leaves it out', { waitingRoom: true }],
    ])('refuses HQ Admin when the PUT %s, and saves nothing', async (_, flags) => {
      stored(false);
      const res = await putHandler(put({ flags }, hqAdmin), {});
      expect(res.statusCode).toBe(403);
      expect(mockDb.get(REF, 'config', 'featureFlags')).toMatchObject({ flags: { enablePayments: false }, version: 2 });
      expect(mockDb.all('audit')).toEqual([]);
    });

    it.each([
      ['the Superadmin role', superadminRole],
      ['a legacy superadmin record without a role', superadmin],
    ])('lets %s change it', async (_, caller) => {
      stored(false);
      expect((await putHandler(put({ flags: { enablePayments: true } }, caller), {})).statusCode).toBe(200);
      expect(mockDb.get(REF, 'config', 'featureFlags').flags.enablePayments).toBe(true);
    });
  });

  it('returns 409 and saves nothing when another update lands between the read and the write', async () => {
    mockDb.put(REF, { pk: 'config', sk: 'featureFlags', flags: { enablePayments: true }, version: 4 });
    const send = mockDb.send;
    mockDb.send = async (cmd) => {
      const res = await send(cmd);
      if (cmd.constructor.name === 'GetItemCommand') {
        mockDb.put(REF, { pk: 'config', sk: 'featureFlags', flags: { enablePayments: false }, version: 5 });
      }
      return res;
    };

    const res = await putHandler(put({ flags: { enablePayments: true, waitingRoom: true } }, superadminRole), {});

    expect(res.statusCode).toBe(409);
    expect(mockDb.get(REF, 'config', 'featureFlags')).toMatchObject({ flags: { enablePayments: false }, version: 5 });
    expect(mockDb.all('audit')).toEqual([]);
  });

  it('starts at version 1 when no flags record exists', async () => {
    const res = await putHandler(put({ flags: { enablePayments: true } }), {});
    expect(data(res).version).toBe(1);
  });

  it('refuses a non-superadmin', async () => {
    const res = await putHandler(put({ flags: { enablePayments: false } }, staff), {});
    expect(res.statusCode).toBe(403);
    expect(mockDb.get(REF, 'config', 'featureFlags')).toBeUndefined();
  });

  it.each([
    ['no flags', {}],
    ['a non-boolean flag', { flags: { enablePayments: 'yes' } }],
  ])('rejects a body with %s', async (_, body) => {
    const res = await putHandler(put(body), {});
    expect(res.statusCode).toBe(400);
    expect(mockDb.get(REF, 'config', 'featureFlags')).toBeUndefined();
  });
});

describe('GET /feature-flags', () => {
  const stored = { pk: 'config', sk: 'featureFlags', flags: { enablePayments: false }, metadata: { lastUpdated: '2026-10-01T00:00:00.000Z' }, version: 3 };

  it('public read returns only the flags', async () => {
    mockDb.put(REF, stored);
    expect(data(await publicGet({ httpMethod: 'GET' }, {}))).toEqual({ enablePayments: false });
  });

  it('public read with admin=true returns the flags and version but not who saved them', async () => {
    mockDb.put(REF, { ...stored, metadata: { ...stored.metadata, updatedBy: 'sub-boss', updatedByUsername: 'pat@gov.bc.ca' } });
    expect(data(await publicGet({ httpMethod: 'GET', queryStringParameters: { admin: 'true' } }, {}))).toEqual({
      flags: { enablePayments: false }, metadata: null, version: 3,
    });
  });

  it('public read defaults to payments on when the record is missing or unreadable', async () => {
    expect(data(await publicGet({ httpMethod: 'GET' }, {}))).toEqual({ enablePayments: true });
    expect(data(await publicGet({ httpMethod: 'GET', queryStringParameters: { admin: 'true' } }, {}))).toEqual({ flags: { enablePayments: true }, metadata: null, version: 0 });
    mockDb.send = async () => { throw new Error('throttled'); };
    const res = await publicGet({ httpMethod: 'GET' }, {});
    expect(res.statusCode).toBe(200);
    expect(data(res)).toEqual({ enablePayments: true });
  });

  it('admin read returns the full record to a superadmin', async () => {
    mockDb.put(REF, stored);
    const res = await adminGet({ httpMethod: 'GET', requestContext: { authorizer: superadmin } }, {});
    expect(data(res)).toEqual({ flags: { enablePayments: false }, metadata: { lastUpdated: '2026-10-01T00:00:00.000Z' }, version: 3 });
  });

  it('admin read defaults when no record exists and refuses non-superadmins', async () => {
    expect(data(await adminGet({ httpMethod: 'GET', requestContext: { authorizer: superadmin } }, {}))).toEqual({ flags: { enablePayments: true }, metadata: null, version: 0 });
    expect((await adminGet({ httpMethod: 'GET', requestContext: { authorizer: staff } }, {})).statusCode).toBe(403);
  });

  it.each([publicGet, adminGet])('answers CORS preflight', async (h) => {
    expect((await h({ httpMethod: 'OPTIONS' }, {})).statusCode).toBe(200);
  });
});
