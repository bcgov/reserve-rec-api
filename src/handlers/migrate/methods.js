const { createHash, timingSafeEqual } = require('crypto');
const { Exception } = require('/opt/base');
const { getOneByGlobalId, TRANSACTIONAL_DATA_TABLE_NAME } = require('/opt/dynamodb');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_REGEX = /^[A-Za-z0-9_-]{43}$/;

// Messages shared by POST /migrate/confirm and POST /migrate/status, so the confirm page shows the same text
// whichever call failed. The page offers a BCSC sign-in, which starts a new migration request.
const MIGRATION_ERRORS = {
  linkInvalid: 'The migration confirmation link is invalid or has expired. Please try logging in using BC Services Card again to re-initiate the migration.',
  linkExpired: 'The migration confirmation link has expired. Please try logging in using BC Services Card again to re-initiate the migration.',
  // A newer BCSC attempt makes a new hold with a new ID, so an older email's link no longer matches
  notFound: 'We could not find this migration request. A newer request may have replaced it. Use the link in your most recent email, or log in with your BC Services Card account to start again.',
  cannotConfirm: 'This migration can no longer be confirmed. Please try logging in using BC Services Card again to re-initiate the migration.',
};

// Prevents timing attacks by ensuring that the comparison takes the same amount of time regardless of
// how many characters match.
function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left, 'hex');
  const rightBuffer = Buffer.from(right, 'hex');
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

// A hold lasts one hour from the refused BCSC sign-in, whatever its status
function isHoldExpired(hold, now = Date.now()) {
  return !Number.isFinite(hold?.holdExpiry) || hold.holdExpiry <= now;
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

// Reads { migrateId, token } from the emailed link and rejects anything that is not well formed.
function parseMigrationLink(event) {
  let body;
  try {
    body = JSON.parse(event?.body || '{}');
  } catch {
    throw new Exception('A valid migration confirmation request is required.', { code: 400 });
  }
  const { migrateId, token } = body;
  if (typeof migrateId !== 'string' || !UUID_REGEX.test(migrateId)
    || typeof token !== 'string' || !TOKEN_REGEX.test(token)) {
    throw new Exception('The migration confirmation link is invalid.', { code: 400 });
  }
  return { migrateId, token };
}

async function getMigrationHold(migrateId) {
  const hold = await getOneByGlobalId(migrateId, TRANSACTIONAL_DATA_TABLE_NAME);
  if (!hold || hold.pk !== 'migrateHold' || hold.globalId !== migrateId
    || !hold.oldParksUsername || !hold.oldParksEmail) {
    throw new Exception(MIGRATION_ERRORS.notFound, { code: 404 });
  }
  return hold;
}

module.exports = {
  MIGRATION_ERRORS,
  getMigrationHold,
  hashToken,
  isHoldExpired,
  parseMigrationLink,
  safeEqual,
};
