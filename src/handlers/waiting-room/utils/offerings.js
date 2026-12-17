'use strict';

const DAYUSE = 'dayuse';

// An activityType not listed here counts as day use, so only types mapped on purpose leave the day-use gate.
const OFFERING_ACTIVITY_TYPES = {
  dayuse: ['dayuse'],
  backcountry: ['backcountryCamp'],
};

const MODE2_COLLECTION_ID = 'MODE2';
const DAYUSE_MODE2_FACILITY_KEY = 'MODE2#global#1';

/** The offering a booking or queue of this activityType belongs to. */
function offeringFor(activityType) {
  for (const [offering, types] of Object.entries(OFFERING_ACTIVITY_TYPES)) {
    if (types.includes(activityType)) return offering;
  }
  return DAYUSE;
}

/**
 * Offering and mode of a queue's facility key (collectionId#activityType#activityId).
 * Mode 2 is an exact match, so a Mode 1 key that merely starts with MODE2 never counts as Mode 2.
 */
function facilityScope(facilityKey) {
  if (facilityKey === DAYUSE_MODE2_FACILITY_KEY) return { off: DAYUSE, m: 2 };
  const [, activityType] = String(facilityKey ?? '').split('#');
  return { off: offeringFor(activityType), m: 1 };
}

/** The offering an active Mode 2 queue holds; one from before offerings were recorded is day use's. */
function mode2Offering(meta) {
  return facilityScope(meta.facilityKey || DAYUSE_MODE2_FACILITY_KEY).off;
}

/** A token's offering and mode; a token without `off` predates the claims and is read from its facility key. */
function tokenScope(payload) {
  return payload.off ? { off: payload.off, m: payload.m } : facilityScope(payload.fk);
}

/**
 * Whether a validated admission token covers a booking. Call only when admission is required,
 * that is when the facility's Mode 1 queue is open or the booking offering's Mode 2 is on.
 *
 * @param {object} payload - Validated token payload
 * @param {{activityType: string, facilityKey: string, startDate: string, mode1Open: boolean}} booking
 * @returns {{ok: true}|{ok: false, code: string}}
 */
function admissionSatisfies(payload, { activityType, facilityKey, startDate, mode1Open }) {
  const { off, m } = tokenScope(payload);
  if (off !== offeringFor(activityType)) return { ok: false, code: 'OFFERING_MISMATCH' };
  if (mode1Open) {
    if (m !== 1) return { ok: false, code: 'MODE1_QUEUE_OPEN' };
    if (payload.fk !== facilityKey) return { ok: false, code: 'FACILITY_MISMATCH' };
    if (payload.dk !== startDate) return { ok: false, code: 'DATE_MISMATCH' };
    return { ok: true };
  }
  if (m === 2) return { ok: true };
  // A Mode 1 token still books the facility and date it was earned for after that queue closes.
  if (payload.fk === facilityKey && payload.dk === startDate) return { ok: true };
  return { ok: false, code: 'MODE2_REQUIRED' };
}

module.exports = {
  DAYUSE,
  MODE2_COLLECTION_ID,
  DAYUSE_MODE2_FACILITY_KEY,
  offeringFor,
  facilityScope,
  mode2Offering,
  admissionSatisfies,
};
