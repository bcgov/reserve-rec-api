'use strict';

const { logger } = require('/opt/base');
const {
  getActiveMode2QueueId,
  getQueueMeta,
  listMode2Schedules,
  getMode2Run,
  recordMode2Run,
} = require('../utils/dynamodb');
const { activateMode2, deactivateMode2, autoOffMs } = require('../utils/mode2');
const { scheduleForDate, runTimes } = require('../utils/mode2-schedule');
const { localDate } = require('../utils/local-time');

// How long a scheduled on keeps retrying, and how long an off may keep failing before it alerts.
const RETRY_WINDOW_MS = 15 * 60 * 1000;
// A late retry this close to the end time would turn on only to turn straight off.
const LATEST_ON_BEFORE_OFF_MS = 2 * 60 * 1000;

const iso = ms => new Date(ms).toISOString();

// Embedded metric format: CloudWatch reads the metric from this log line, so it must be bare JSON.
function emitFailedRun() {
  process.stdout.write(`${JSON.stringify({
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [{
        Namespace: process.env.MODE2_METRIC_NAMESPACE,
        Dimensions: [[]],
        Metrics: [{ Name: 'FailedRun', Unit: 'Count' }],
      }],
    },
    FailedRun: 1,
  })}\n`);
}

const outcome = (result, message) => ({ result, message, at: new Date().toISOString() });

/** Turns Mode 2 off once its autoOffAt has passed. Returns the META still on, or null. */
async function turnOffIfDue(nowMs) {
  const queueId = await getActiveMode2QueueId();
  const meta = queueId ? await getQueueMeta(queueId) : null;
  if (!meta) return null;
  const on = meta.queueStatus !== 'closed';
  const offMs = autoOffMs(meta);
  // A pointer to a closed META is an off that failed partway: retried here like any other.
  if (nowMs < offMs) return on ? meta : null;

  let error;
  try {
    await deactivateMode2();
  } catch (err) {
    error = err;
  }
  // The queue id ends in the local date it was turned on; that date's run item records the off.
  const runDate = queueId.split('#').pop();
  const run = await getMode2Run(runDate);
  const recordOff = run?.on && run.queueId === queueId
    ? result => recordMode2Run(runDate, 'off', result, { scheduleId: run.scheduleId, queueId })
    : async () => {};
  if (!error) {
    logger.info(`Mode 2 scheduler: turned ${queueId} off, autoOffAt ${iso(offMs)}`);
    await recordOff(outcome('ok', 'Turned off'));
    return null;
  }
  logger.error(`Mode 2 scheduler: turning ${queueId} off failed, autoOffAt ${iso(offMs)}: ${error.message}`);
  await recordOff(outcome('failed', error.message));
  if (nowMs - offMs >= RETRY_WINDOW_MS) emitFailedRun();
  return on ? meta : null;
}

/** Turns Mode 2 on for today's schedule, retrying a failure until the window closes. */
async function turnOnIfDue(today, nowMs, activeMeta) {
  const schedule = scheduleForDate(await listMode2Schedules(), today);
  if (!schedule) return;
  const { onMs, firstReleaseMs, offMs } = runTimes(schedule, today);
  if (nowMs < onMs) return;
  const run = await getMode2Run(today);
  if (run?.on && run.on.result !== 'failed') return;

  const { scheduleId } = schedule;
  if (nowMs > onMs + RETRY_WINDOW_MS) {
    if (run?.on && !run.on.alerted) {
      logger.error(`Mode 2 scheduler: schedule ${scheduleId} could not turn Mode 2 on within 15 minutes of ${schedule.onAt}: ${run.on.message}`);
      emitFailedRun();
      await recordMode2Run(today, 'on', { ...run.on, alerted: true }, { scheduleId });
    }
    return;
  }

  if (activeMeta) {
    logger.info(`Mode 2 scheduler: schedule ${scheduleId} skipped, Mode 2 already on (${activeMeta.pk})`);
    await recordMode2Run(today, 'on', outcome('skipped', 'Already on'), { scheduleId, queueId: activeMeta.pk });
    return;
  }

  if (nowMs >= offMs - LATEST_ON_BEFORE_OFF_MS) {
    logger.error(`Mode 2 scheduler: schedule ${scheduleId} not turned on, too close to its end time ${iso(offMs)}`);
    await recordMode2Run(today, 'on', outcome('failed', 'Too close to its end time to turn on'), { scheduleId });
    return;
  }

  try {
    const { queueId } = await activateMode2({
      batchSize: schedule.batchSize,
      releaseIntervalSeconds: schedule.releaseIntervalSeconds,
      releaseMode: schedule.releaseMode,
      // A retry after the first release time releases at once.
      firstReleaseAt: firstReleaseMs > nowMs ? iso(firstReleaseMs) : undefined,
      autoOffAt: iso(offMs),
      scheduleId,
    });
    logger.info(`Mode 2 scheduler: schedule ${scheduleId} turned ${queueId} on, autoOffAt ${iso(offMs)}`);
    await recordMode2Run(today, 'on', outcome('ok', 'Turned on'), { scheduleId, queueId });
  } catch (err) {
    logger.error(`Mode 2 scheduler: schedule ${scheduleId} could not turn Mode 2 on: ${err.message}`);
    await recordMode2Run(today, 'on', outcome('failed', err.message), { scheduleId });
  }
}

/** Runs every minute (EventBridge, reserved concurrency 1): off before on. */
exports.handler = async () => {
  const nowMs = Date.now();
  const activeMeta = await turnOffIfDue(nowMs);
  await turnOnIfDue(localDate(nowMs), nowMs, activeMeta);
};
