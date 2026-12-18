'use strict';

const { logger } = require('/opt/base');
const { publish } = require('../../admin-realtime/publish');

/**
 * Tells open admin waiting room pages to refetch. Never throws: the feed is a convenience,
 * so a Mode 2 switch or a release must not fail because it did.
 */
async function notifyWaitingRoomChanged({ offering, id }) {
  if (!process.env.ADMIN_REALTIME_TABLE_NAME || !process.env.ADMIN_REALTIME_MANAGEMENT_ENDPOINT) {
    logger.debug('Admin realtime feed not configured, waitingRoom change not sent', { offering, id });
    return;
  }
  try {
    await publish('waitingRoom', { type: 'changed', id, data: { offering } });
  } catch (err) {
    logger.warn('Admin realtime waitingRoom change not sent', { offering, id, error: err?.name, message: err?.message });
  }
}

module.exports = { notifyWaitingRoomChanged };
