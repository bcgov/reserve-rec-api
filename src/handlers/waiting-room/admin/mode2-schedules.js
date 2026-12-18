'use strict';

const { randomUUID } = require('crypto');
const { Exception, logger, sendResponse, checkAuthContext } = require('/opt/base');
const {
  listMode2Schedules,
  getMode2Schedule,
  putMode2Schedule,
  deleteMode2Schedule,
  getMode2Run,
  listMode2Runs,
} = require('../utils/dynamodb');
const { nextRun, validateSchedule } = require('../utils/mode2-schedule');
const { localDate, addDays } = require('../utils/local-time');
const { DAYUSE, parseOffering } = require('../utils/offerings');
const { notifyWaitingRoomChanged } = require('../utils/notify-admin');

const RECENT_RUN_DAYS = 3;

const toRun = r => ({
  date: r.date,
  scheduleId: r.scheduleId,
  queueId: r.queueId ?? null,
  on: r.on ? { result: r.on.result, message: r.on.message, at: r.on.at } : null,
  off: r.off ? { result: r.off.result, message: r.off.message, at: r.off.at } : null,
});

async function list(offering, nowMs) {
  const today = localDate(nowMs);
  const [schedules, runs] = await Promise.all([
    listMode2Schedules(offering),
    listMode2Runs(addDays(today, 1 - RECENT_RUN_DAYS), offering),
  ]);
  return sendResponse(200, {
    schedules: schedules.map(s => ({
      ...s,
      ...(s.skipDates && { skipDates: s.skipDates.filter(d => d >= today) }),
      ...nextRun(s, schedules, nowMs),
    })),
    runs: runs.map(toRun),
  }, 'Success');
}

async function create(body, adminId, nowMs) {
  const offering = parseOffering(body.offering);
  const [others, todayRun] = await Promise.all([listMode2Schedules(offering), getMode2Run(localDate(nowMs), offering)]);
  const fields = validateSchedule(body, { others, todayRun, nowMs });
  const at = new Date(nowMs).toISOString();
  const schedule = {
    scheduleId: randomUUID(), offering, ...fields, createdBy: adminId, updatedBy: adminId, createdAt: at, updatedAt: at,
  };
  await putMode2Schedule(schedule);
  logger.info(`Mode 2 schedule ${schedule.scheduleId} created by ${adminId}`, { schedule });
  await notifyWaitingRoomChanged({ offering, id: schedule.scheduleId });
  return sendResponse(201, { schedule }, 'Schedule created');
}

async function update(scheduleId, body, adminId, nowMs) {
  const existing = await getMode2Schedule(scheduleId);
  if (!existing) throw new Exception('Schedule not found', { code: 404 });
  if (typeof body.updatedAt !== 'string') throw new Exception('updatedAt is required', { code: 400 });
  const stale = new Exception('The schedule was changed by someone else; reload it and try again', { code: 409 });
  if (body.updatedAt !== existing.updatedAt) throw stale;

  // A schedule keeps the offering it was created for.
  const offering = existing.offering ?? DAYUSE;
  const [all, todayRun] = await Promise.all([listMode2Schedules(offering), getMode2Run(localDate(nowMs), offering)]);
  const others = all.filter(s => s.scheduleId !== scheduleId);
  const fields = validateSchedule(body, { others, todayRun, nowMs, existing });
  const schedule = {
    scheduleId,
    offering,
    ...fields,
    createdBy: existing.createdBy,
    createdAt: existing.createdAt,
    updatedBy: adminId,
    updatedAt: new Date(nowMs).toISOString(),
  };
  if (!(await putMode2Schedule(schedule, body.updatedAt))) throw stale;
  logger.info(`Mode 2 schedule ${scheduleId} updated by ${adminId}`, { schedule });
  await notifyWaitingRoomChanged({ offering, id: scheduleId });
  return sendResponse(200, { schedule }, 'Schedule updated');
}

async function remove(scheduleId, adminId) {
  const deleted = await deleteMode2Schedule(scheduleId);
  if (!deleted) throw new Exception('Schedule not found', { code: 404 });
  logger.info(`Mode 2 schedule ${scheduleId} deleted by ${adminId}`);
  await notifyWaitingRoomChanged({ offering: deleted.offering ?? DAYUSE, id: scheduleId });
  return sendResponse(200, { scheduleId }, 'Schedule deleted');
}

exports.handler = async (event) => {
  logger.info(`WaitingRoom admin MODE2-SCHEDULES ${event?.httpMethod}`);

  try {
    const adminId = checkAuthContext(event, 'superadmin')?.sub;
    const scheduleId = event?.pathParameters?.scheduleId;
    const nowMs = Date.now();
    const body = () => JSON.parse(event?.body || '{}');

    switch (event?.httpMethod) {
      case 'GET': return await list(parseOffering(event?.queryStringParameters?.offering), nowMs);
      case 'POST': return await create(body(), adminId, nowMs);
      case 'PUT': return await update(scheduleId, body(), adminId, nowMs);
      case 'DELETE': return await remove(scheduleId, adminId);
      default: throw new Exception('Method not allowed', { code: 405 });
    }
  } catch (err) {
    if (err instanceof Exception || err.code) {
      return sendResponse(err.code || 500, null, err.message, err);
    }
    if (err instanceof SyntaxError) {
      return sendResponse(400, null, 'Request body must be JSON', err);
    }
    logger.error('WaitingRoom MODE2-SCHEDULES error:', err);
    return sendResponse(500, null, 'Internal server error', err);
  }
};
