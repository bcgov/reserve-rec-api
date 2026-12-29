'use strict';

const { Exception } = require('/opt/base');
const { localDate, localToUtcMs, addDays, isLocalDate, isLocalTime } = require('./local-time');
const { parseBatchSettings, parseStayOnMinutes } = require('./mode2');

const MIN_RELEASE_GAP_MINUTES = 2;
const MAX_LOOKAHEAD_DAYS = 366;

const minutesOf = hhmm => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

function runsOn(schedule, date) {
  if (schedule.kind === 'once') return schedule.date === date;
  return date >= schedule.startDate
    && (!schedule.endDate || date <= schedule.endDate)
    && !(schedule.skipDates || []).includes(date);
}

/** The enabled schedule that runs on `date`; a `once` wins over a `daily`. */
function scheduleForDate(schedules, date) {
  const due = schedules.filter(s => s.enabled && runsOn(s, date));
  return due.find(s => s.kind === 'once') || due[0] || null;
}

/** UTC instants of a schedule's run on `date`. firstReleaseMs is null in manual release mode. */
function runTimes(schedule, date) {
  const onMs = localToUtcMs(date, schedule.onAt);
  const firstReleaseMs = schedule.firstReleaseAt ? localToUtcMs(date, schedule.firstReleaseAt) : null;
  const offMs = (firstReleaseMs ?? onMs) + schedule.stayOnMinutes * 60 * 1000;
  return { onMs, firstReleaseMs, offMs };
}

/** The schedule's next run that has not turned on yet, as ISO times. */
function nextRun(schedule, schedules, nowMs) {
  const none = { nextOnAt: null, nextOffAt: null };
  if (!schedule.enabled) return none;
  const first = schedule.kind === 'once' ? schedule.date : schedule.startDate;
  let date = first > localDate(nowMs) ? first : localDate(nowMs);
  for (let i = 0; i < MAX_LOOKAHEAD_DAYS; i++, date = addDays(date, 1)) {
    if (schedule.kind === 'daily' && schedule.endDate && date > schedule.endDate) break;
    if (scheduleForDate(schedules, date)?.scheduleId === schedule.scheduleId) {
      const { onMs, offMs } = runTimes(schedule, date);
      if (onMs > nowMs) return { nextOnAt: new Date(onMs).toISOString(), nextOffAt: new Date(offMs).toISOString() };
    }
    if (schedule.kind === 'once') break;
  }
  return none;
}

const fail = message => { throw new Exception(message, { code: 400 }); };

const rangesOverlap = (a, b) => a.startDate <= (b.endDate || '9999-12-31') && b.startDate <= (a.endDate || '9999-12-31');

/** Stored fields of a POST or PUT body, checked against `others` (every other schedule), today's run item
 *  and, on PUT, the stored schedule. Throws a 400 Exception naming the first rule broken. */
function validateSchedule(body, { others, todayRun, nowMs, existing = null }) {
  const { kind, onAt, firstReleaseAt } = body;
  if (kind !== 'once' && kind !== 'daily') fail('kind must be once or daily');
  if (!isLocalTime(onAt)) fail('onAt must be a time as HH:MM');

  const batch = parseBatchSettings(body);
  if (batch.releaseMode === 'manual') {
    if (firstReleaseAt != null) fail('firstReleaseAt applies to auto release only');
  } else {
    if (!isLocalTime(firstReleaseAt)) fail('firstReleaseAt must be a time as HH:MM');
    if (minutesOf(firstReleaseAt) - minutesOf(onAt) < MIN_RELEASE_GAP_MINUTES) {
      fail(`firstReleaseAt must be at least ${MIN_RELEASE_GAP_MINUTES} minutes after onAt`);
    }
  }
  const stayOnMinutes = parseStayOnMinutes(body.stayOnMinutes, { required: true });
  const offMinutes = minutesOf(batch.releaseMode === 'manual' ? onAt : firstReleaseAt) + stayOnMinutes;
  if (offMinutes >= 24 * 60) fail('Mode 2 must turn off on the same day it turns on');

  const today = localDate(nowMs);
  const fields = {
    kind,
    onAt,
    ...(batch.releaseMode === 'auto' && { firstReleaseAt }),
    stayOnMinutes,
    ...batch,
    enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
  };

  if (kind === 'once') {
    if (!isLocalDate(body.date)) fail('date must be a date as YYYY-MM-DD');
    // Pausing or resuming a started once leaves its times alone, so it is not "in the past".
    const updated = { ...fields, date: body.date };
    const sameRun = existing?.kind === 'once'
      && ['date', 'onAt', 'firstReleaseAt', 'stayOnMinutes'].every(k => existing[k] === updated[k]);
    if (!sameRun && localToUtcMs(body.date, onAt) <= nowMs) fail('That date and on time have already passed');
    if (others.some(o => o.kind === 'once' && o.date === body.date)) fail(`A one-date schedule already exists for ${body.date}`);
    if (!sameRun && body.date === today && todayRun?.on) {
      fail('A schedule already ran today; change Mode 2 by hand for today');
    }
    return { ...fields, date: body.date };
  }

  const { startDate, endDate = null, skipDates = [] } = body;
  if (!isLocalDate(startDate)) fail('startDate must be a date as YYYY-MM-DD');
  if (endDate != null && (!isLocalDate(endDate) || endDate < startDate)) {
    fail('endDate must be a date as YYYY-MM-DD, on or after startDate');
  }
  if (!Array.isArray(skipDates) || !skipDates.every(isLocalDate)) fail('skipDates must be dates as YYYY-MM-DD');
  const daily = { startDate, endDate: endDate ?? null };
  if (others.some(o => o.kind === 'daily' && rangesOverlap(o, daily))) {
    fail('A daily schedule already covers some of these dates');
  }
  return { ...fields, ...daily, skipDates: [...new Set(skipDates.filter(d => d >= today))].sort() };
}

module.exports = { scheduleForDate, runTimes, nextRun, validateSchedule };
