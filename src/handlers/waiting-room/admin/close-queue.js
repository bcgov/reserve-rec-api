'use strict';

const { Exception, logger, sendResponse, checkAuthContext } = require('/opt/base');
const { getQueueMeta, updateQueueMetaStatus, queryQueueEntries, updateQueueEntryStatus } = require('../utils/dynamodb');
const { queueOffering } = require('../utils/offerings');
const { notifyWaitingRoomChanged } = require('../utils/notify-admin');

exports.handler = async (event) => {
  logger.info('WaitingRoom admin CLOSE-QUEUE');

  try {
    checkAuthContext(event, 'superadmin');

    const queueId = event?.pathParameters?.queueId
      ? decodeURIComponent(event.pathParameters.queueId)
      : null;

    if (!queueId) {
      throw new Exception('Missing path parameter: queueId', { code: 400 });
    }

    const meta = await getQueueMeta(queueId);
    if (!meta) {
      throw new Exception('Queue not found', { code: 404 });
    }
    if (meta.queueStatus === 'closed') {
      return sendResponse(200, { queueId, alreadyClosed: true, abandonedCount: 0 }, 'Queue already closed');
    }

    // Force-close the queue (no condition — admin override regardless of current status)
    await updateQueueMetaStatus(queueId, 'closed');

    // Abandon all active entries
    const activeEntries = await queryQueueEntries(queueId, { statuses: ['waiting', 'admitting'] });
    const now = Math.floor(Date.now() / 1000);
    let abandonedCount = 0;

    for (const entry of activeEntries) {
      await updateQueueEntryStatus(entry.pk, entry.userId, 'abandoned', null, { abandonedAt: now });
      abandonedCount++;
    }

    // Notify each active client that the queue was force-closed, then disconnect.
    // Without the message, the client's onclose just reconnects and the user keeps
    // waiting. The 'queueClosed' message tells the client to bypass the queue and
    // proceed to the booking flow.
    const endpoint = process.env.WEBSOCKET_MANAGEMENT_ENDPOINT;
    if (endpoint && activeEntries.length > 0) {
      const {
        ApiGatewayManagementApiClient,
        PostToConnectionCommand,
        DeleteConnectionCommand,
      } = require('@aws-sdk/client-apigatewaymanagementapi');
      const wsClient = new ApiGatewayManagementApiClient({ endpoint });
      const closedMsg = Buffer.from(JSON.stringify({ type: 'queueClosed' }));

      for (const entry of activeEntries) {
        if (!entry.connectionId) continue;
        try {
          await wsClient.send(new PostToConnectionCommand({
            ConnectionId: entry.connectionId,
            Data: closedMsg,
          }));
        } catch (err) {
          logger.warn(`Could not push queueClosed to ${entry.connectionId}: ${err.message}`);
        }
        try {
          await wsClient.send(new DeleteConnectionCommand({ ConnectionId: entry.connectionId }));
        } catch (err) {
          logger.warn(`Could not delete connection ${entry.connectionId}: ${err.message}`);
        }
      }
    }

    logger.info(`Force-closed queue ${queueId}, abandoned ${abandonedCount} entries`);
    await notifyWaitingRoomChanged({ offering: queueOffering(queueId), id: queueId });

    return sendResponse(200, { queueId, closedAt: now, abandonedCount }, 'Queue closed');

  } catch (err) {
    if (err instanceof Exception || err.code) {
      return sendResponse(err.code || 500, null, err.message, err);
    }
    logger.error('WaitingRoom CLOSE-QUEUE error:', err);
    return sendResponse(500, null, 'Internal server error', err);
  }
};
