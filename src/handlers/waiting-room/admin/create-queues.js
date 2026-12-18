'use strict';

const { Exception, logger, sendResponse, checkAuthContext } = require('/opt/base');
const { buildQueueId, createQueueMeta, getQueueMeta, putQueueMeta, getActiveMode2Meta, listMode2Schedules } = require('../utils/dynamodb');
const { MODE2_COLLECTION_ID, offeringFor } = require('../utils/offerings');
const { autoOffMs } = require('../utils/mode2');
const { scheduleForDate, runTimes } = require('../utils/mode2-schedule');
const { localDate, localDateTime } = require('../utils/local-time');
const { notifyWaitingRoomChanged } = require('../utils/notify-admin');

const TTL_BUFFER_HOURS = 48; // Queue META TTL: openingTime + 48h

// Statuses where overwriting an existing queue's META is safe.
// 'pre-open' = not yet opened; 'closed' = lifecycle complete.
// Any other status (randomizing, releasing) means an active queue with
// admitted/in-flight users — refuse to overwrite.
const SAFE_TO_OVERWRITE_STATUSES = ['pre-open', 'closed'];

exports.handler = async (event) => {
  logger.info('WaitingRoom admin CREATE-QUEUES');

  try {
    checkAuthContext(event, 'superadmin');

    const body = JSON.parse(event?.body || '{}');
    const { collectionId, activityType, activityId, openingTimes } = body;

    if (!collectionId || !activityType || !activityId) {
      throw new Exception('Missing required fields: collectionId, activityType, activityId', { code: 400 });
    }
    // Mode 2 owns the QUEUE#MODE2 prefix: release and turning Mode 2 off treat every queue under it as Mode 2.
    if (String(collectionId).startsWith(MODE2_COLLECTION_ID)) {
      throw new Exception(`collectionId must not start with ${MODE2_COLLECTION_ID}; it is reserved for Mode 2`, { code: 400 });
    }
    if (!Array.isArray(openingTimes) || openingTimes.length === 0) {
      throw new Exception('openingTimes must be a non-empty array of { startDate, openingTime }', { code: 400 });
    }

    // Mode 1 and Mode 2 don't run together: no facility queue opens while its offering's Mode 2 is on or scheduled.
    const offering = offeringFor(activityType);
    const mode2Meta = await getActiveMode2Meta(offering);
    const mode2OffMs = mode2Meta ? autoOffMs(mode2Meta) : null;
    const schedules = await listMode2Schedules(offering);
    const mode2Overlap = (openingTimeMs) => {
      if (mode2OffMs && openingTimeMs < mode2OffMs) return `Mode 2 is on until ${localDateTime(mode2OffMs)}`;
      const date = localDate(openingTimeMs);
      const schedule = scheduleForDate(schedules, date);
      if (!schedule) return null;
      const { onMs, offMs } = runTimes(schedule, date);
      return openingTimeMs >= onMs && openingTimeMs < offMs
        ? `A Mode 2 schedule runs from ${localDateTime(onMs)} to ${localDateTime(offMs).slice(11)}`
        : null;
    };

    const created = [];
    const errors = [];

    for (const { startDate, openingTime } of openingTimes) {
      if (!startDate || !openingTime) {
        errors.push({ startDate, reason: 'Missing startDate or openingTime' });
        continue;
      }

      const openingTimeMs = new Date(openingTime).getTime();
      if (isNaN(openingTimeMs)) {
        errors.push({ startDate, reason: `Invalid openingTime: ${openingTime}` });
        continue;
      }

      const overlap = mode2Overlap(openingTimeMs);
      if (overlap) {
        errors.push({ startDate, reason: `${overlap} (Pacific); a facility queue can't open during Mode 2` });
        continue;
      }

      const queueId = buildQueueId(collectionId, activityType, activityId, startDate);
      const now = Math.floor(Date.now() / 1000);
      const openingTimeUnix = Math.floor(openingTimeMs / 1000);
      const ttl = openingTimeUnix + TTL_BUFFER_HOURS * 3600;

      const meta = {
        pk: queueId,
        sk: 'META',
        queueStatus: 'pre-open',
        collectionId,
        activityType,
        activityId,
        startDate,
        openingTime,
        totalEntries: 0,
        admittedCount: 0,
        createdAt: now,
        updatedAt: now,
        ttl,
      };

      try {
        await createQueueMeta(meta);
        created.push({ queueId, startDate, openingTime });
        logger.info(`Created queue: ${queueId}`);
      } catch (err) {
        if (err.name !== 'ConditionalCheckFailedException') {
          errors.push({ startDate, reason: err.message });
          continue;
        }

        // Queue already exists — overwrite if it's in a safe state with no entries.
        const existing = await getQueueMeta(queueId);
        const status = existing?.queueStatus;
        const total = existing?.totalEntries ?? 0;

        if (SAFE_TO_OVERWRITE_STATUSES.includes(status) && total === 0) {
          await putQueueMeta({ ...meta, createdAt: existing.createdAt ?? now });
          created.push({ queueId, startDate, openingTime, overwrote: true });
          logger.info(`Overwrote empty queue: ${queueId} (was '${status}')`);
        } else {
          errors.push({
            startDate,
            reason: `Queue exists with status '${status}' and ${total} entries; close+delete it before recreating`,
          });
        }
      }
    }

    // All queues of one request share an offering, so one event covers them.
    if (created.length > 0) {
      await notifyWaitingRoomChanged({ offering, id: created[0].queueId });
    }

    const statusCode = created.length > 0 ? 200 : 400;
    return sendResponse(statusCode, { created, errors }, `Created ${created.length} queue(s)`);

  } catch (err) {
    if (err instanceof Exception || err.code) {
      return sendResponse(err.code || 500, null, err.message, err);
    }
    logger.error('WaitingRoom CREATE-QUEUES error:', err);
    return sendResponse(500, null, 'Internal server error', err);
  }
};
