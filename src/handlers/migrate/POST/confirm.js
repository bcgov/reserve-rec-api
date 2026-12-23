const { Exception, logger, sendResponse } = require('/opt/base');
const {
  DynamoDBClient,
  UpdateItemCommand,
} = require('@aws-sdk/client-dynamodb');
const {
  CognitoIdentityProviderClient,
  AdminUpdateUserAttributesCommand,
} = require('@aws-sdk/client-cognito-identity-provider');
const { unmarshall } = require('@aws-sdk/util-dynamodb');
const {
  migrationsEnabled,
  TRANSACTIONAL_DATA_TABLE_NAME,
} = require('/opt/dynamodb');
const { canonicalizeEmail } = require('/opt/emailBlocklist');
const { MIGRATION_ERRORS, getMigrationHold, hashToken, isHoldExpired, parseMigrationLink, safeEqual } = require('../methods');

const dynamodb = new DynamoDBClient({ region: process.env.AWS_REGION });
const cognito = new CognitoIdentityProviderClient({ region: process.env.AWS_REGION });
const CLAIM_TABLE_NAME = process.env.CLAIM_TABLE_NAME;
const PUBLIC_USER_POOL_ID = process.env.PUBLIC_USER_POOL_ID;

exports.handler = async (event, context) => {
  try {
    if (!(await migrationsEnabled())) {
      throw new Exception('Migration is currently unavailable.', { code: 403 });
    }

    const { migrateId, token } = parseMigrationLink(event);
    let hold = await getMigrationHold(migrateId);

    if (hold.status === 'completed') {
      return sendResponse(200, { status: hold.status }, 'Migration already ready. Login through BC Services Card to continue.', null, context);
    }

    // A confirmed hold that expired can no longer be finished: the BCSC sign-in would mark it expired
    if (hold.status === 'confirmed' && isHoldExpired(hold)) {
      throw new Exception(MIGRATION_ERRORS.linkExpired, { code: 410 });
    }

    // If the hold is confirmed but the token hash is missing, it means the migration was already confirmed and the token was removed
    if (hold.status === 'confirmed' && !hold.emailConfirmationTokenHash) {
      return sendResponse(200, { status: hold.status }, 'Migration already confirmed.', null, context);
    }

    // If the hold is not pending or confirmed, it means the migration was either cancelled or expired
    if (hold.status !== 'pending' && hold.status !== 'confirmed') {
      throw new Exception(MIGRATION_ERRORS.cannotConfirm, { code: 409 });
    }

    const tokenHash = hashToken(token);
    
    // If the hold has a token hash, we need to check if the provided token matches the hash and if the token has expired
    if (hold.emailConfirmationTokenHash) {
      
      // If the token hash does not match, throw an error
      if (!safeEqual(hold.emailConfirmationTokenHash, tokenHash)) {
        throw new Exception(MIGRATION_ERRORS.linkInvalid, { code: 400 });
      }

      // If the hold is pending and the token or the hold has expired, throw an error
      if (hold.status === 'pending'
        && (!Number.isFinite(hold.emailConfirmationExpiresAt)
          || hold.emailConfirmationExpiresAt <= Date.now()
          || isHoldExpired(hold))) {
        throw new Exception(MIGRATION_ERRORS.linkExpired, { code: 410 });
      }

    // If the hold is confirmed and the token has expired, throw an error
    } else if (hold.status !== 'confirmed') {
      throw new Exception(MIGRATION_ERRORS.linkInvalid, { code: 400 });
    }

    // If the hold is pending, update the hold to confirmed
    if (hold.status === 'pending') {
      const now = Date.now();
      try {
        await dynamodb.send(new UpdateItemCommand({
          TableName: TRANSACTIONAL_DATA_TABLE_NAME,
          Key: {
            pk: { S: 'migrateHold' },
            sk: { S: hold.sk },
          },
          UpdateExpression: 'SET #status = :confirmed, #confirmedAt = :now, #updatedAt = :now',
          ConditionExpression: '#status = :pending AND #tokenHash = :tokenHash AND #tokenExpiresAt > :now AND #holdExpiry > :now AND #globalId = :migrateId',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#confirmedAt': 'emailConfirmationConfirmedAt',
            '#updatedAt': 'updatedAt',
            '#tokenHash': 'emailConfirmationTokenHash',
            '#tokenExpiresAt': 'emailConfirmationExpiresAt',
            '#holdExpiry': 'holdExpiry',
            '#globalId': 'globalId',
          },
          ExpressionAttributeValues: {
            ':pending': { S: 'pending' },
            ':confirmed': { S: 'confirmed' },
            ':now': { N: String(now) },
            ':tokenHash': { S: tokenHash },
            ':migrateId': { S: migrateId },
          },
          // The globalId index read above can lag, so take the item's real state from the failed write
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }));
      } catch (error) {
        if (error?.name !== 'ConditionalCheckFailedException') throw error;
        const current = error.Item ? unmarshall(error.Item) : null;
        // Another request (double click, second tab) confirmed this same hold first: finish the same way.
        // A different globalId means a newer hold replaced this one under the same username.
        if (current?.status !== 'confirmed' || current.globalId !== migrateId) {
          throw new Exception(MIGRATION_ERRORS.cannotConfirm, { code: 409 });
        }
        hold = current;
      }
    }

    // Move the claim from pending to confirmed. postAuthentication reads it at each BC Parks sign-in and
    // reports the confirmed transfer until the hold expires, so the app can send the user to finish it.
    const email = canonicalizeEmail(hold.oldParksEmail);
    try {
      await dynamodb.send(new UpdateItemCommand({
        TableName: CLAIM_TABLE_NAME,
        Key: { pk: { S: email } },
        UpdateExpression: 'SET #pending = :false, #confirmedUntil = :holdExpiry',
        ConditionExpression: '#owner = :owner AND #source = :source AND #migrateId = :migrateId',
        ExpressionAttributeNames: {
          '#pending': 'migrateHoldPending',
          '#confirmedUntil': 'migrateConfirmedUntil',
          '#owner': 'owner',
          '#source': 'source',
          '#migrateId': 'migrateId',
        },
        ExpressionAttributeValues: {
          ':false': { BOOL: false },
          ':holdExpiry': { N: String(hold.holdExpiry) },
          ':owner': { S: hold.oldParksUsername },
          ':source': { S: 'bcparks' },
          ':migrateId': { S: migrateId },
        },
      }));
    } catch (error) {
      if (error?.name !== 'ConditionalCheckFailedException') throw error;
      // The email's claim now belongs to a newer migration request or another account
      throw new Exception(MIGRATION_ERRORS.cannotConfirm, { code: 409 });
    }

    await cognito.send(new AdminUpdateUserAttributesCommand({
      UserPoolId: PUBLIC_USER_POOL_ID,
      Username: hold.oldParksUsername,
      UserAttributes: [
        { Name: 'custom:migrationPending', Value: 'confirmed' },
        { Name: 'custom:migrationId', Value: migrateId },
        { Name: 'custom:migrationTargetName', Value: hold.newBcscName || 'none' },
      ],
    }));

    await dynamodb.send(new UpdateItemCommand({
      TableName: TRANSACTIONAL_DATA_TABLE_NAME,
      Key: {
        pk: { S: 'migrateHold' },
        sk: { S: hold.sk },
      },
      UpdateExpression: 'REMOVE #tokenHash, #tokenExpiresAt',
      ConditionExpression: '#status = :confirmed AND #globalId = :migrateId',
      ExpressionAttributeNames: {
        '#status': 'status',
        '#tokenHash': 'emailConfirmationTokenHash',
        '#tokenExpiresAt': 'emailConfirmationExpiresAt',
        '#globalId': 'globalId',
      },
      ExpressionAttributeValues: {
        ':confirmed': { S: 'confirmed' },
        ':migrateId': { S: migrateId },
      },
    }));

    return sendResponse(200, { status: 'confirmed' }, 'Migration confirmed. Sign out and sign in with BCSC to continue.', null, context);
  } catch (error) {
    return sendResponse(
      Number(error?.code) || 500,
      error?.data || null,
      error?.message || 'Unable to confirm the migration.',
      error?.error || null,
      context,
    );
  }
};
