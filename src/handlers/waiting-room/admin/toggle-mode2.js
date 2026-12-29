'use strict';

const { Exception, logger, sendResponse, checkAuthContext } = require('/opt/base');
const {
  activateMode2,
  deactivateMode2,
  autoOffAtFrom,
  parseBatchSettings,
  parseStayOnMinutes,
} = require('../utils/mode2');
const { parseOffering } = require('../utils/offerings');

const MAX_FIRST_RELEASE_AHEAD_MS = 24 * 60 * 60 * 1000;

exports.handler = async (event) => {
  logger.info('WaitingRoom admin TOGGLE-MODE2');

  try {
    const authContext = checkAuthContext(event, 'superadmin');

    const body = JSON.parse(event?.body || '{}');

    if (typeof body.active !== 'boolean') {
      throw new Exception('Missing required field: active (boolean)', { code: 400 });
    }

    const offering = parseOffering(body.offering);
    const { batchSize, releaseIntervalSeconds, releaseMode } = parseBatchSettings(body);

    if (!body.active) {
      const result = await deactivateMode2(offering);
      logger.info(`${offering} Mode 2 toggled: active=false by ${authContext?.sub}, functions=${result.functionNames.join(', ')}`);
      return sendResponse(200, {
        offering,
        active: false,
        functionName: result.functionNames[0],
        ...result,
      }, 'Mode 2 deactivated');
    }

    let firstReleaseAt;
    if (body.firstReleaseAt != null) {
      if (releaseMode === 'manual') {
        throw new Exception('firstReleaseAt applies to auto release only', { code: 400 });
      }
      const firstReleaseDate = new Date(typeof body.firstReleaseAt === 'string' ? body.firstReleaseAt : NaN);
      if (Number.isNaN(firstReleaseDate.getTime())) {
        throw new Exception('firstReleaseAt must be a valid ISO 8601 date', { code: 400 });
      }
      const msAhead = firstReleaseDate.getTime() - Date.now();
      if (msAhead <= 0) {
        throw new Exception('firstReleaseAt must be in the future', { code: 400 });
      }
      if (msAhead > MAX_FIRST_RELEASE_AHEAD_MS) {
        throw new Exception('firstReleaseAt must be no more than 24 hours ahead', { code: 400 });
      }
      firstReleaseAt = firstReleaseDate.toISOString();
    }

    const stayOnMinutes = parseStayOnMinutes(body.stayOnMinutes);
    const autoOffAt = autoOffAtFrom(firstReleaseAt ? Date.parse(firstReleaseAt) : Date.now(), stayOnMinutes);

    const result = await activateMode2({ offering, batchSize, releaseIntervalSeconds, releaseMode, firstReleaseAt, autoOffAt });
    logger.info(`${offering} Mode 2 toggled: active=true by ${authContext?.sub}, functions=${result.functionNames.join(', ')}`);

    return sendResponse(200, {
      offering,
      active: true,
      functionName: result.functionNames[0],
      ...result,
      batchSize,
      releaseIntervalSeconds,
      releaseMode,
      firstReleaseAt,
      stayOnMinutes,
      autoOffAt,
    }, 'Mode 2 activated');

  } catch (err) {
    if (err instanceof Exception || err.code) {
      return sendResponse(err.code || 500, null, err.message, err);
    }
    logger.error('WaitingRoom TOGGLE-MODE2 error:', err);
    return sendResponse(500, null, 'Internal server error', err);
  }
};
