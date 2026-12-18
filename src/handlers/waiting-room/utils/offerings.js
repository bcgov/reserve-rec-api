'use strict';

const { Exception } = require('/opt/base');

const DAYUSE = 'dayuse';

// An activityType not listed here counts as day use, so only types mapped on purpose leave the day-use gate.
const OFFERING_ACTIVITY_TYPES = {
  dayuse: ['dayuse'],
  backcountry: ['backcountryCamp'],
};

const MODE2_COLLECTION_ID = 'MODE2';

// Each offering's Mode 2 and admission ids. Day use keeps the ids it had before Mode 2 was per offering,
// so nothing stored moves; that is why its key says global.
const OFFERING_IDS = {
  dayuse: {
    mode2FacilityKey: 'MODE2#global#1',
    mode2PointerSk: 'ACTIVE',
    mode2RunPk: 'MODE2RUN',
    cookieName: 'bcparks-admission',
    viewerFunctions: [
      { env: 'VIEWER_FUNCTION_NAME', prefix: '' },
      { env: 'FRONT_DOOR_VIEWER_FUNCTION_NAME', prefix: '/dayuse' },
    ],
  },
  backcountry: {
    mode2FacilityKey: 'MODE2#backcountry#1',
    mode2PointerSk: 'ACTIVE#backcountry',
    mode2RunPk: 'MODE2RUN#backcountry',
    cookieName: 'bcparks-admission-backcountry',
    viewerFunctions: [{ env: 'BACKCOUNTRY_VIEWER_FUNCTION_NAME', prefix: '/backcountry' }],
  },
};
const OFFERINGS = Object.keys(OFFERING_ACTIVITY_TYPES);

/** A request's `offering`: missing is day use, anything not offered is a 400 Exception. */
function parseOffering(value) {
  if (value == null || value === '') return DAYUSE;
  if (!OFFERINGS.includes(value)) {
    throw new Exception(`offering must be one of ${OFFERINGS.join(', ')}`, { code: 400 });
  }
  return value;
}

/** Prefix of every Mode 2 queue id of an offering, one per local date. */
function mode2QueuePrefix(offering) {
  return `QUEUE#${OFFERING_IDS[offering].mode2FacilityKey}#`;
}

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
  const mode2 = OFFERINGS.find(off => OFFERING_IDS[off].mode2FacilityKey === facilityKey);
  if (mode2) return { off: mode2, m: 2 };
  const [, activityType] = String(facilityKey ?? '').split('#');
  return { off: offeringFor(activityType), m: 1 };
}

/** The offering of a queue id (QUEUE#collectionId#activityType#activityId#date). */
function queueOffering(queueId) {
  return facilityScope(String(queueId ?? '').split('#').slice(1, 4).join('#')).off;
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
  OFFERINGS,
  OFFERING_IDS,
  MODE2_COLLECTION_ID,
  parseOffering,
  mode2QueuePrefix,
  offeringFor,
  facilityScope,
  queueOffering,
  admissionSatisfies,
};
