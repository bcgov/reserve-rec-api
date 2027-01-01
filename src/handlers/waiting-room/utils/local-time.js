'use strict';

// A fixed offset: BC stays on daylight time all year, but Node's bundled tz data may still shift America/Vancouver in winter.
const OFFSET = '-07:00';
const OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Local date (YYYY-MM-DD) of an instant. */
function localDate(ms = Date.now()) {
  return new Date(ms - OFFSET_MS).toISOString().slice(0, 10);
}

/** Local date and time (YYYY-MM-DD-HHMMSS) of an instant, for ids. */
function localStamp(ms = Date.now()) {
  return new Date(ms - OFFSET_MS).toISOString().slice(0, 19).replace('T', '-').replace(/:/g, '');
}

/** Local date and time (YYYY-MM-DD HH:MM) of an instant, for messages. */
function localDateTime(ms) {
  return new Date(ms - OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');
}

/** UTC instant (ms) of a local date and HH:MM. */
function localToUtcMs(date, hhmm) {
  return Date.parse(`${date}T${hhmm}:00${OFFSET}`);
}

function addDays(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function isLocalDate(value) {
  return typeof value === 'string' && DATE_RE.test(value) && addDays(value, 0) === value;
}

function isLocalTime(value) {
  return typeof value === 'string' && TIME_RE.test(value);
}

module.exports = { localDate, localStamp, localDateTime, localToUtcMs, addDays, isLocalDate, isLocalTime };
