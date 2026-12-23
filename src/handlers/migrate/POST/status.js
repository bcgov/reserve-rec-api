const { Exception, sendResponse } = require('/opt/base');
const { migrationsEnabled } = require('/opt/dynamodb');
const { MIGRATION_ERRORS, getMigrationHold, hashToken, isHoldExpired, parseMigrationLink, safeEqual } = require('../methods');

// Read-only check for the emailed confirmation link. The confirm page calls it on load, so it can send a
// used link home or straight to BCSC sign-in without first showing "Start transfer". It never changes the hold.
// Once a hold is confirmed the token hash is removed, so confirmed and completed holds cannot check the token;
// they show only the status, which POST /migrate/confirm already shows for the same request.
exports.handler = async (event, context) => {
  try {
    if (!(await migrationsEnabled())) {
      throw new Exception('Migration is currently unavailable.', { code: 403 });
    }

    const { migrateId, token } = parseMigrationLink(event);
    const hold = await getMigrationHold(migrateId);

    // Only pending, confirmed, or completed holds are valid
    if (hold.status !== 'pending' && hold.status !== 'confirmed' && hold.status !== 'completed') {
      throw new Exception(MIGRATION_ERRORS.cannotConfirm, { code: 409 });
    }

    // While the token hash is still on the hold, the link must match it
    if (hold.emailConfirmationTokenHash) {
      if (!safeEqual(hold.emailConfirmationTokenHash, hashToken(token))) {
        throw new Exception(MIGRATION_ERRORS.linkInvalid, { code: 400 });
      }
    } else if (hold.status === 'pending') {
      throw new Exception(MIGRATION_ERRORS.linkInvalid, { code: 400 });
    }

    // A pending link also expires on its own; a confirmed transfer can only be finished before the hold expires
    if (hold.status === 'pending'
      && (!Number.isFinite(hold.emailConfirmationExpiresAt) || hold.emailConfirmationExpiresAt <= Date.now())) {
      throw new Exception(MIGRATION_ERRORS.linkExpired, { code: 410 });
    }
    if (hold.status !== 'completed' && isHoldExpired(hold)) {
      throw new Exception(MIGRATION_ERRORS.linkExpired, { code: 410 });
    }

    return sendResponse(200, { status: hold.status }, 'Migration status found.', null, context);
  } catch (error) {
    return sendResponse(
      Number(error?.code) || 500,
      error?.data || null,
      error?.message || 'Unable to check the migration.',
      error?.error || null,
      context,
    );
  }
};
