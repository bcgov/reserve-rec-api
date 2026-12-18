'use strict';

const TAB_ID = /^[A-Za-z0-9-]{1,64}$/;

/** The client's per-tab id, or null when it is missing or malformed. */
function parseTabId(value) {
  return typeof value === 'string' && TAB_ID.test(value) ? value : null;
}

/**
 * Whether the entry holds a live connection from a tab other than tabId.
 * A connection with no stored tab counts as another tab.
 */
function isOtherSession(entry, tabId) {
  return !!entry.connectionId && !entry.disconnectedAt && (!entry.tabId || entry.tabId !== tabId);
}

/**
 * Whether a later claim replaced this token's admission. An entry without an admissionId
 * was claimed before admission ids existed, so any token still counts for it.
 */
function isAdmissionSuperseded(entry, payload) {
  return !!entry.admissionId && payload.aid !== entry.admissionId;
}

module.exports = { parseTabId, isOtherSession, isAdmissionSuperseded };
