const { requestIdentity, Exception, logger, sendResponse, checkAuthContext, adminContext, requireRole, writeAuditLog, getNowISO } = require('/opt/base');
const { getOne, marshall, batchWriteData, REFERENCE_DATA_TABLE_NAME, AUDIT_TABLE_NAME, PutItemCommand } = require('/opt/dynamodb');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');

const dynamoClient = new DynamoDBClient({ region: process.env.AWS_REGION || 'ca-central-1' });

exports.handler = async (event, context) => {
  logger.info('Update Feature Flags', requestIdentity(event));

  // Handle CORS preflight
  if (event?.httpMethod === 'OPTIONS') {
    return sendResponse(200, null, 'Success', null, context);
  }

  try {
    // HQ Admin carries the superadmin permission value, so this admits HQ Admin and Superadmin
    const authContext = checkAuthContext(event, 'superadmin');
    const { role } = adminContext(event);

    const body = JSON.parse(event?.body);
    if (!body || !body.flags) {
      throw new Exception('Request body with flags is required', { code: 400 });
    }

    // Validate flag values are all booleans
    for (const [key, value] of Object.entries(body.flags)) {
      if (typeof value !== 'boolean') {
        throw new Exception(`Flag "${key}" must be a boolean value`, { code: 400 });
      }
    }

    const currentConfig = await getOne('config', 'featureFlags', REFERENCE_DATA_TABLE_NAME);
    const previousFlags = currentConfig?.flags || {};

    if (role && body.flags.enablePayments !== (previousFlags.enablePayments ?? true)) {
      requireRole(event, 'superadmin');
    }

    // Build updated record
    const timestamp = getNowISO();
    const readVersion = currentConfig?.version;
    const updatedConfig = {
      pk: 'config',
      sk: 'featureFlags',
      flags: body.flags,
      metadata: {
        lastUpdated: timestamp,
        updatedBy: authContext.userId || 'unknown',
        updatedByUsername: authContext.username || 'unknown'
      },
      version: (readVersion || 0) + 1
    };

    // The role check above was made against the flags read here, so the write must not land
    // on top of a newer version.
    const putCommand = new PutItemCommand({
      TableName: REFERENCE_DATA_TABLE_NAME,
      Item: marshall(updatedConfig, { removeUndefinedValues: true }),
      ...(readVersion === undefined
        ? { ConditionExpression: 'attribute_not_exists(version)' }
        : { ConditionExpression: 'version = :read', ExpressionAttributeValues: marshall({ ':read': readVersion }) })
    });
    try {
      await dynamoClient.send(putCommand);
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') {
        throw new Exception('Feature flags were changed by someone else. Reload and try again.', { code: 409 });
      }
      throw error;
    }

    await writeAuditLog(
      authContext.sub,
      'featureFlags',
      'FEATURE_FLAGS_UPDATE',
      {
        previousFlags,
        newFlags: body.flags,
        userId: authContext.sub,
        role: role || 'none',
        changedBy: authContext.username || authContext.sub,
        timestamp
      },
      marshall,
      batchWriteData,
      AUDIT_TABLE_NAME
    );

    logger.info('Feature flags updated successfully', { updatedBy: authContext.sub, role, newFlags: body.flags });

    return sendResponse(200, {
      flags: updatedConfig.flags,
      metadata: updatedConfig.metadata,
      version: updatedConfig.version
    }, 'Feature flags updated successfully', null, context);

  } catch (error) {
    logger.error('Error updating feature flags', error?.message || error);
    return sendResponse(
      Number(error?.code) || 400,
      null,
      error?.message || 'Error updating feature flags',
      error?.message || 'Unknown error',
      context
    );
  }
};
