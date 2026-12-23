const { createHash } = require('crypto');

const mockDdbSend = jest.fn();
const mockCognitoSend = jest.fn();
const mockGetOne = jest.fn();
const mockGetOneByGlobalId = jest.fn();
const mockSendMigrationConfirmationEmail = jest.fn();
const mockLogger = { error: jest.fn() };

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn().mockImplementation(() => ({ send: mockDdbSend })),
  UpdateItemCommand: jest.fn().mockImplementation((input) => ({ input })),
}));
jest.mock('@aws-sdk/client-cognito-identity-provider', () => ({
  CognitoIdentityProviderClient: jest.fn().mockImplementation(() => ({ send: mockCognitoSend })),
  AdminUpdateUserAttributesCommand: jest.fn().mockImplementation((input) => ({ input })),
}));
jest.mock('/opt/base', () => {
  class Exception extends Error {
    constructor(message, options = {}) {
      super(message);
      this.code = options.code;
      this.data = options.data;
      this.error = options.error;
    }
  }
  return {
    Exception,
    logger: mockLogger,
    sendResponse: (statusCode, data, message) => ({ statusCode, data, message }),
  };
});
jest.mock('/opt/dynamodb', () => ({
  getOne: (...args) => mockGetOne(...args),
  getOneByGlobalId: mockGetOneByGlobalId,
  migrationsEnabled: async () => (await mockGetOne('config', 'featureFlags'))?.flags?.enableMigrations === true,
  TRANSACTIONAL_DATA_TABLE_NAME: 'transactional-data',
}));
jest.mock('/opt/emailBlocklist', () => ({
  canonicalizeEmail: (email) => email.trim().toLowerCase(),
}));
jest.mock('../../../../lib/handlers/emailDispatch/utils', () => ({
  sendMigrationConfirmationEmail: mockSendMigrationConfirmationEmail,
}));

process.env.CLAIM_TABLE_NAME = 'email-claims';
process.env.PUBLIC_USER_POOL_ID = 'public-user-pool';
process.env.PUBLIC_FRONTEND_DOMAIN = 'reserve.example.test/dayuse';

const { handler: sendEmail } = require('../POST/sendEmail');
const { handler: confirmMigration } = require('../POST/confirm');
const { handler: migrationStatus } = require('../POST/status');

const MIGRATE_ID = '4e707c5a-68f1-4728-b09e-2b5b691b86e6';
const TOKEN = 'a'.repeat(43);

function makeHold(overrides = {}) {
  return {
    pk: 'migrateHold',
    sk: 'bcsc-user',
    globalId: MIGRATE_ID,
    status: 'pending',
    holdExpiry: Date.now() + 60_000,
    oldParksUsername: 'parks@example.test',
    oldParksEmail: 'Parks@Example.Test',
    newBcscName: 'Test BCSC User',
    ...overrides,
  };
}

describe('migration email confirmation handlers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetOne.mockResolvedValue({ flags: { enableMigrations: true } });
    mockDdbSend.mockResolvedValue({});
    mockCognitoSend.mockResolvedValue({});
    mockSendMigrationConfirmationEmail.mockResolvedValue({});
  });

  it('sends a one-time email only for the authenticated BC Parks account', async () => {
    mockGetOneByGlobalId.mockResolvedValue(makeHold());

    const response = await sendEmail({
      pathParameters: { migrateId: MIGRATE_ID },
      requestContext: { authorizer: { isAuthenticated: 'true', username: 'parks@example.test' } },
    });

    expect(response.statusCode).toBe(200);
    const update = mockDdbSend.mock.calls[0][0].input;
    expect(update.TableName).toBe('transactional-data');
    expect(update.ExpressionAttributeNames['#tokenHash']).toBe('emailConfirmationTokenHash');
    expect(mockSendMigrationConfirmationEmail).toHaveBeenCalledWith(expect.objectContaining({
      recipientEmail: 'Parks@Example.Test',
      destinationName: 'Test BCSC User',
      migrateId: MIGRATE_ID,
      confirmationUrl: expect.stringMatching(/^https:\/\/reserve\.example\.test\/dayuse\/migration-confirm#/),
    }));
    const { confirmationUrl } = mockSendMigrationConfirmationEmail.mock.calls[0][0];
    expect(confirmationUrl).toContain('token=');
  });

  it('rejects a user who does not own the BC Parks account on the hold', async () => {
    mockGetOneByGlobalId.mockResolvedValue(makeHold());

    const response = await sendEmail({
      pathParameters: { migrateId: MIGRATE_ID },
      requestContext: { authorizer: { isAuthenticated: 'true', username: 'someone-else' } },
    });

    expect(response.statusCode).toBe(403);
    expect(mockDdbSend).not.toHaveBeenCalled();
    expect(mockSendMigrationConfirmationEmail).not.toHaveBeenCalled();
  });

  it('does not send migration email when migrations are disabled', async () => {
    mockGetOne.mockResolvedValue({ flags: { enableMigrations: false } });

    const response = await sendEmail({
      pathParameters: { migrateId: MIGRATE_ID },
      requestContext: { authorizer: { isAuthenticated: 'true', username: 'parks@example.test' } },
    });

    expect(response.statusCode).toBe(403);
    expect(mockGetOneByGlobalId).not.toHaveBeenCalled();
    expect(mockDdbSend).not.toHaveBeenCalled();
    expect(mockSendMigrationConfirmationEmail).not.toHaveBeenCalled();
  });

  it('confirms the hold with the token and marks the claim and Cognito user as confirmed', async () => {
    const hold = makeHold({
      emailConfirmationTokenHash: createHash('sha256').update(TOKEN).digest('hex'),
      emailConfirmationExpiresAt: Date.now() + 60_000,
    });
    mockGetOneByGlobalId.mockResolvedValue(hold);

    const response = await confirmMigration({
      body: JSON.stringify({ migrateId: MIGRATE_ID, token: TOKEN }),
    });

    expect(response.statusCode).toBe(200);
    const updates = mockDdbSend.mock.calls.map(([command]) => command.input);
    expect(updates[0].ExpressionAttributeNames['#status']).toBe('status');
    expect(updates[1]).toMatchObject({
      TableName: 'email-claims',
      Key: { pk: { S: 'parks@example.test' } },
      ExpressionAttributeNames: { '#confirmedUntil': 'migrateConfirmedUntil' },
      ExpressionAttributeValues: { ':false': { BOOL: false }, ':holdExpiry': { N: String(hold.holdExpiry) } },
    });
    expect(mockCognitoSend.mock.calls[0][0].input).toMatchObject({
      UserPoolId: 'public-user-pool',
      Username: 'parks@example.test',
      UserAttributes: [
        { Name: 'custom:migrationPending', Value: 'confirmed' },
        { Name: 'custom:migrationId', Value: MIGRATE_ID },
        { Name: 'custom:migrationTargetName', Value: 'Test BCSC User' },
      ],
    });
    expect(updates[2].UpdateExpression).toContain('REMOVE');
  });

  it('rejects a token that does not match the stored hash', async () => {
    mockGetOneByGlobalId.mockResolvedValue(makeHold({
      emailConfirmationTokenHash: createHash('sha256').update('b'.repeat(43)).digest('hex'),
      emailConfirmationExpiresAt: Date.now() + 60_000,
    }));

    const response = await confirmMigration({
      body: JSON.stringify({ migrateId: MIGRATE_ID, token: TOKEN }),
    });

    expect(response.statusCode).toBe(400);
    expect(mockDdbSend).not.toHaveBeenCalled();
    expect(mockCognitoSend).not.toHaveBeenCalled();
  });

  it('does not confirm migration when migrations are disabled', async () => {
    mockGetOne.mockResolvedValue({ flags: { enableMigrations: false } });

    const response = await confirmMigration({
      body: JSON.stringify({ migrateId: MIGRATE_ID, token: TOKEN }),
    });

    expect(response.statusCode).toBe(403);
    expect(mockGetOneByGlobalId).not.toHaveBeenCalled();
    expect(mockDdbSend).not.toHaveBeenCalled();
    expect(mockCognitoSend).not.toHaveBeenCalled();
  });

  it('returns success for an already-confirmed and fully finalized hold', async () => {
    mockGetOneByGlobalId.mockResolvedValue(makeHold({
      status: 'confirmed',
      emailConfirmationTokenHash: undefined,
    }));

    const response = await confirmMigration({
      body: JSON.stringify({ migrateId: MIGRATE_ID, token: TOKEN }),
    });

    expect(response.statusCode).toBe(200);
    expect(mockDdbSend).not.toHaveBeenCalled();
    expect(mockCognitoSend).not.toHaveBeenCalled();
  });

  describe('confirm races and expiry', () => {
    const TOKEN_HASH = createHash('sha256').update(TOKEN).digest('hex');
    const pendingHold = () => makeHold({ emailConfirmationTokenHash: TOKEN_HASH, emailConfirmationExpiresAt: Date.now() + 60_000 });
    const confirmEvent = { body: JSON.stringify({ migrateId: MIGRATE_ID, token: TOKEN }) };
    function conditionFailed(item) {
      const error = new Error('The conditional request failed');
      error.name = 'ConditionalCheckFailedException';
      if (item) error.Item = item;
      return error;
    }

    it('finishes from the failed write when another request confirmed the same hold first', async () => {
      mockGetOneByGlobalId.mockResolvedValue(pendingHold());
      mockDdbSend.mockRejectedValueOnce(conditionFailed({
        pk: { S: 'migrateHold' },
        sk: { S: 'bcsc-user' },
        globalId: { S: MIGRATE_ID },
        status: { S: 'confirmed' },
        holdExpiry: { N: String(Date.now() + 60_000) },
        oldParksUsername: { S: 'parks@example.test' },
        oldParksEmail: { S: 'Parks@Example.Test' },
      }));

      const response = await confirmMigration(confirmEvent);

      expect(response.statusCode).toBe(200);
      expect(response.data).toEqual({ status: 'confirmed' });
      // No second read through the globalId index, which can lag
      expect(mockGetOneByGlobalId).toHaveBeenCalledTimes(1);
      expect(mockDdbSend.mock.calls[0][0].input.ReturnValuesOnConditionCheckFailure).toBe('ALL_OLD');
      expect(mockCognitoSend).toHaveBeenCalled();
    });

    it.each([
      ['a newer hold replaced it', { globalId: { S: 'f'.repeat(8) + '-0000-4000-8000-000000000000' }, status: { S: 'confirmed' } }],
      ['the hold is no longer pending or confirmed', { globalId: { S: MIGRATE_ID }, status: { S: 'expired' } }],
      ['the item is gone', null],
    ])('refuses with 409 when %s', async (_label, item) => {
      mockGetOneByGlobalId.mockResolvedValue(pendingHold());
      mockDdbSend.mockRejectedValueOnce(conditionFailed(item));

      const response = await confirmMigration(confirmEvent);

      expect(response.statusCode).toBe(409);
      expect(mockCognitoSend).not.toHaveBeenCalled();
    });

    it('refuses with 409, not 500, when the email claim moved to another request', async () => {
      mockGetOneByGlobalId.mockResolvedValue(pendingHold());
      mockDdbSend
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(conditionFailed());

      const response = await confirmMigration(confirmEvent);

      expect(response.statusCode).toBe(409);
      expect(mockCognitoSend).not.toHaveBeenCalled();
    });

    it('returns 410 for a pending hold that expired before its link', async () => {
      mockGetOneByGlobalId.mockResolvedValue(makeHold({
        emailConfirmationTokenHash: TOKEN_HASH,
        emailConfirmationExpiresAt: Date.now() + 60_000,
        holdExpiry: Date.now() - 1,
      }));

      const response = await confirmMigration(confirmEvent);

      expect(response.statusCode).toBe(410);
      expect(mockDdbSend).not.toHaveBeenCalled();
    });

    it.each([
      ['confirm', () => confirmMigration(confirmEvent)],
      ['status', () => migrationStatus(confirmEvent)],
    ])('%s returns 410 for a confirmed hold that expired', async (_label, call) => {
      mockGetOneByGlobalId.mockResolvedValue(makeHold({ status: 'confirmed', holdExpiry: Date.now() - 1 }));

      const response = await call();

      expect(response.statusCode).toBe(410);
      expect(mockDdbSend).not.toHaveBeenCalled();
      expect(mockCognitoSend).not.toHaveBeenCalled();
    });

    it('still reports a completed hold after its expiry time', async () => {
      mockGetOneByGlobalId.mockResolvedValue(makeHold({ status: 'completed', holdExpiry: Date.now() - 1 }));

      expect((await migrationStatus(confirmEvent)).data).toEqual({ status: 'completed' });
    });
  });

  describe('migration status check', () => {
    const TOKEN_HASH = createHash('sha256').update(TOKEN).digest('hex');
    const checkStatus = (token = TOKEN) => migrationStatus({
      body: JSON.stringify({ migrateId: MIGRATE_ID, token }),
    });

    function expectNoWrites() {
      expect(mockDdbSend).not.toHaveBeenCalled();
      expect(mockCognitoSend).not.toHaveBeenCalled();
    }

    it('returns pending for a valid unused link without changing the hold', async () => {
      mockGetOneByGlobalId.mockResolvedValue(makeHold({
        emailConfirmationTokenHash: TOKEN_HASH,
        emailConfirmationExpiresAt: Date.now() + 60_000,
      }));

      const response = await checkStatus();

      expect(response.statusCode).toBe(200);
      expect(response.data).toEqual({ status: 'pending' });
      expect(mockGetOneByGlobalId).toHaveBeenCalledWith(MIGRATE_ID, 'transactional-data');
      expectNoWrites();
    });

    it('rejects a pending link whose token does not match', async () => {
      mockGetOneByGlobalId.mockResolvedValue(makeHold({
        emailConfirmationTokenHash: TOKEN_HASH,
        emailConfirmationExpiresAt: Date.now() + 60_000,
      }));

      const response = await checkStatus('b'.repeat(43));

      expect(response.statusCode).toBe(400);
      expect(response.data).toBeNull();
      expectNoWrites();
    });

    it('rejects a pending hold that has no token hash', async () => {
      mockGetOneByGlobalId.mockResolvedValue(makeHold());

      const response = await checkStatus();

      expect(response.statusCode).toBe(400);
      expectNoWrites();
    });

    it.each([
      ['the link', { emailConfirmationExpiresAt: Date.now() - 1 }],
      ['the hold', { emailConfirmationExpiresAt: Date.now() + 60_000, holdExpiry: Date.now() - 1 }],
    ])('returns 410 when %s has expired', async (_label, overrides) => {
      mockGetOneByGlobalId.mockResolvedValue(makeHold({ emailConfirmationTokenHash: TOKEN_HASH, ...overrides }));

      const response = await checkStatus();

      expect(response.statusCode).toBe(410);
      expectNoWrites();
    });

    it.each(['confirmed', 'completed'])('returns %s for a used link whose token hash was removed', async (status) => {
      mockGetOneByGlobalId.mockResolvedValue(makeHold({ status, emailConfirmationTokenHash: undefined }));

      const response = await checkStatus();

      expect(response.statusCode).toBe(200);
      expect(response.data).toEqual({ status });
      expectNoWrites();
    });

    it('checks the token while a confirmed hold still has its hash', async () => {
      mockGetOneByGlobalId.mockResolvedValue(makeHold({ status: 'confirmed', emailConfirmationTokenHash: TOKEN_HASH }));

      expect((await checkStatus()).data).toEqual({ status: 'confirmed' });
      expect((await checkStatus('b'.repeat(43))).statusCode).toBe(400);
      expectNoWrites();
    });

    it.each([
      ['an expired link', { emailConfirmationTokenHash: TOKEN_HASH, emailConfirmationExpiresAt: Date.now() - 1 }, 410],
      ['a token that does not match', { emailConfirmationTokenHash: 'b'.repeat(64), emailConfirmationExpiresAt: Date.now() + 60_000 }, 400],
      ['a cancelled hold', { status: 'cancelled' }, 409],
    ])('gives the same message as confirm for %s, pointing to a BCSC sign-in', async (_label, overrides, code) => {
      mockGetOneByGlobalId.mockResolvedValue(makeHold(overrides));
      const event = { body: JSON.stringify({ migrateId: MIGRATE_ID, token: TOKEN }) };

      const status = await migrationStatus(event);
      const confirm = await confirmMigration(event);

      expect(status.statusCode).toBe(code);
      expect(confirm.statusCode).toBe(code);
      expect(confirm.message).toBe(status.message);
      expect(status.message).toContain('BC Services Card');
    });

    it('returns 409 for a cancelled hold', async () => {
      mockGetOneByGlobalId.mockResolvedValue(makeHold({ status: 'cancelled' }));

      const response = await checkStatus();

      expect(response.statusCode).toBe(409);
      expectNoWrites();
    });

    it('returns 404 for an unknown migration ID', async () => {
      mockGetOneByGlobalId.mockResolvedValue(null);

      const response = await checkStatus();

      expect(response.statusCode).toBe(404);
    });

    it('rejects a malformed link before reading the hold', async () => {
      const response = await migrationStatus({ body: JSON.stringify({ migrateId: 'nope', token: TOKEN }) });

      expect(response.statusCode).toBe(400);
      expect(mockGetOneByGlobalId).not.toHaveBeenCalled();
    });

    it('does not read the hold when migrations are disabled', async () => {
      mockGetOne.mockResolvedValue({ flags: { enableMigrations: false } });

      const response = await checkStatus();

      expect(response.statusCode).toBe(403);
      expect(mockGetOneByGlobalId).not.toHaveBeenCalled();
    });
  });
});
