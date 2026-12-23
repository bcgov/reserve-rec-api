'use strict';

const { logger, redactEvent } = require('/opt/base');
const {
  getQueueEntry,
  setConnectionId,
  putConnectionRecord,
} = require('../utils/dynamodb');
const { createConnectionPoster } = require('../utils/push');
const { parseTabId } = require('../utils/session');

const ACTIVE_STATUSES = ['waiting', 'admitting', 'admitted'];

/**
 * WebSocket $connect handler.
 *
 * Called after the Lambda authorizer approves the connection.
 * The authorizer context provides userId and queueId.
 *
 * Responsibilities:
 * 1. Verify user has an active entry in the queue
 * 2. If a different connectionId is already stored on the entry, tell it it was replaced, then disconnect it
 * 3. Store the new connectionId and the client's tab id on the queue entry
 * 4. Write a connection record (CONN#<connectionId>) for disconnect lookup
 */
exports.handler = async (event) => {
  logger.debug('WebSocket $connect:', JSON.stringify(redactEvent(event)));

  const connectionId = event.requestContext?.connectionId;
  const userId = event.requestContext?.authorizer?.userId;
  const queueId = event.requestContext?.authorizer?.queueId;
  const tabId = parseTabId(event.queryStringParameters?.tab);

  if (!connectionId || !userId || !queueId) {
    logger.error('Connect: missing connectionId, userId, or queueId', { connectionId, userId, queueId });
    return { statusCode: 400 };
  }

  try {
    // Verify active queue entry exists
    const entry = await getQueueEntry(queueId, userId);
    if (!entry) {
      logger.info(`Connect: no entry for ${userId} in queue ${queueId}`);
      return { statusCode: 403 };
    }
    if (!ACTIVE_STATUSES.includes(entry.status)) {
      logger.info(`Connect: entry status '${entry.status}' is not active for ${userId}`);
      return { statusCode: 403 };
    }

    // Disconnect previous connection if a different one exists
    if (entry.connectionId && entry.connectionId !== connectionId) {
      const endpoint = process.env.WEBSOCKET_MANAGEMENT_ENDPOINT;
      if (endpoint) {
        // The replaced page stops reconnecting on this message; a failed post still closes it.
        await createConnectionPoster()(entry.connectionId, { type: 'sessionReplaced' });
        try {
          const { ApiGatewayManagementApiClient, DeleteConnectionCommand } = require('@aws-sdk/client-apigatewaymanagementapi');
          const wsClient = new ApiGatewayManagementApiClient({ endpoint });
          await wsClient.send(new DeleteConnectionCommand({ ConnectionId: entry.connectionId }));
          logger.info(`Disconnected previous connection ${entry.connectionId} for ${userId}`);
        } catch (err) {
          // Ignore GoneException — old connection is already gone
          logger.debug(`Could not delete previous connection ${entry.connectionId}:`, err.message);
        }
      }
    }

    // Write connection record first (idempotent by connectionId PK; an orphan from a crash
    // here is cleaned up by TTL in 1h — benign). Then update the queue entry.
    await putConnectionRecord(connectionId, queueId, userId);

    // Store new connectionId on the entry (clears disconnectedAt if present)
    await setConnectionId(queueId, userId, connectionId, tabId);

    logger.info(`WebSocket connected: ${connectionId} → ${userId} in ${queueId}`);
    return { statusCode: 200 };

  } catch (err) {
    logger.error('WebSocket $connect error:', { connectionId, userId, queueId, error: err.message });
    return { statusCode: 500 };
  }
};
