'use strict';

const { Exception, logger } = require('/opt/base');
const {
  CloudFrontClient,
  GetFunctionCommand,
  UpdateFunctionCommand,
  PublishFunctionCommand,
} = require('@aws-sdk/client-cloudfront');
const {
  putQueueMeta,
  updateQueueMetaStatus,
  scanQueuesByStatus,
  getQueueMeta,
  getActiveMode2QueueId,
  setActiveMode2QueueId,
  clearActiveMode2QueueId,
} = require('./dynamodb');
const { abandonActiveEntries } = require('./abandon');
const { localStamp } = require('./local-time');
const { DAYUSE, OFFERING_IDS, mode2QueuePrefix } = require('./offerings');
const { notifyWaitingRoomChanged } = require('./notify-admin');

const REGION = 'us-east-1'; // CloudFront is a global service, API endpoint is us-east-1

// Every Mode 2 run turns itself off; a request without a length gets the longest.
const STAY_ON_MIN_MINUTES = 15;
const STAY_ON_MAX_MINUTES = 180;

let _cfClient;
function getCFClient() {
  if (!_cfClient) {
    _cfClient = new CloudFrontClient({ region: REGION });
  }
  return _cfClient;
}

// Gates booking paths for users without the offering's admission cookie. A front door fn ('/dayuse',
// '/backcountry') is its behavior's only viewer-request fn, so it always carries the SPA deep-link fallback too.
function buildViewerFnCode(active, prefix, cookieName) {
  const p = prefix || '';
  const c = `cookies['${cookieName}']`;
  const lines = [
    'async function handler(event) {',
    '  var request = event.request;',
    '  var uri = request.uri;',
  ];
  if (active) {
    lines.push(
      `  var gated = uri === '${p}/checkout' || uri.startsWith('${p}/checkout/')`,
      `           || uri === '${p}/reservation-flow' || uri.startsWith('${p}/reservation-flow/')`,
      `           || uri === '${p}/cart' || uri.startsWith('${p}/cart/')`,
      `           || uri === '${p}/facility' || uri.startsWith('${p}/facility/')`,
      `           || uri === '${p}/booking-confirmation' || uri.startsWith('${p}/booking-confirmation/')`,
      `           || uri === '${p}/payment-retry';`,
      '  var cookies = request.cookies;',
      `  if (gated && !(${c} && ${c}.value)) {`,
      // Redirect (not rewrite) so the browser URL ends in waitingroom.html;
      // waitingroom.js derives its API base from that path.
      `    return { statusCode: 302, statusDescription: 'Found', headers: { location: { value: '${p}/waitingroom.html?returnUrl=' + encodeURIComponent(uri) } } };`,
      '  }',
    );
  }
  if (p) {
    lines.push(
      '  // SPA deep-link fallback: extension-less URIs resolve client-side.',
      "  if (uri.lastIndexOf('.') < uri.lastIndexOf('/')) {",
      `    request.uri = '${p}/index.html';`,
      '  }',
    );
  }
  lines.push('  return request;', '}');
  return lines.join('\n');
}

// The offering's viewer fns this environment deploys (day use: the standalone distribution's and the front door's).
function getTargets(offering) {
  const { viewerFunctions } = OFFERING_IDS[offering];
  const targets = viewerFunctions
    .filter(({ env }) => process.env[env])
    .map(({ env, prefix }) => ({ name: process.env[env], prefix }));
  if (targets.length === 0) {
    const envs = viewerFunctions.map(({ env }) => env).join(' or ');
    throw new Exception(`${envs} not configured — ${offering} Mode 2 CF Function not deployed`, { code: 503 });
  }
  return targets;
}

// Names a new queue only; readers find the active one through the pointer.
// The local time gives each activation its own queue; the id must still start its last part with the
// local date (the scheduler reads it) and sort by age (the queue monitor picks the newest).
function newMode2QueueId(offering) {
  return `${mode2QueuePrefix(offering)}${localStamp()}`;
}

/** ISO time `stayOnMinutes` after `baseMs`. */
function autoOffAtFrom(baseMs, stayOnMinutes) {
  return new Date(baseMs + stayOnMinutes * 60 * 1000).toISOString();
}

/** When an on Mode 2 queue turns off; a queue from before autoOffAt existed gets the longest run from its creation. */
function autoOffMs(meta) {
  return meta.autoOffAt
    ? Date.parse(meta.autoOffAt)
    : meta.createdAt * 1000 + STAY_ON_MAX_MINUTES * 60 * 1000;
}

/** Batch settings with the toggle's defaults and limits. Throws a 400 Exception. */
function parseBatchSettings(body) {
  const batchSize = typeof body.batchSize === 'number' ? body.batchSize : 50;
  const releaseIntervalSeconds = typeof body.releaseIntervalSeconds === 'number' ? body.releaseIntervalSeconds : 300;
  const releaseMode = body.releaseMode === 'manual' ? 'manual' : 'auto';

  if (batchSize < 1 || batchSize > 10000) {
    throw new Exception('batchSize must be between 1 and 10000', { code: 400 });
  }
  if (releaseIntervalSeconds < 30 || releaseIntervalSeconds > 86400) {
    throw new Exception('releaseIntervalSeconds must be between 30 and 86400', { code: 400 });
  }
  return { batchSize, releaseIntervalSeconds, releaseMode };
}

/** `stayOnMinutes` from a request, 180 when missing. Throws a 400 Exception. */
function parseStayOnMinutes(value, { required = false } = {}) {
  if (value == null && !required) return STAY_ON_MAX_MINUTES;
  if (!Number.isInteger(value) || value < STAY_ON_MIN_MINUTES || value > STAY_ON_MAX_MINUTES) {
    throw new Exception(`stayOnMinutes must be a whole number from ${STAY_ON_MIN_MINUTES} to ${STAY_ON_MAX_MINUTES}`, { code: 400 });
  }
  return value;
}

// Updates and publishes each target's viewer function. Targets go one at a time;
// the error names those already published so the operator can retry (idempotent).
// The SDK reports some management API failures (such as a 410 with no body) as UnknownError; the status says which.
function describeError(err) {
  const status = err.$metadata?.httpStatusCode;
  return `${err.name}${status ? ` (HTTP ${status})` : ''}: ${err.message}`;
}

async function publishViewerFunctions(targets, active, queueId, offering) {
  const client = getCFClient();
  const comment = active ? `ACTIVE:${queueId}` : 'WR Mode 2 viewer-request gate — PASS-THROUGH';
  const published = [];
  try {
    for (const target of targets) {
      const targetGet = await client.send(new GetFunctionCommand({ Name: target.name, Stage: 'LIVE' }));
      const updateResult = await client.send(new UpdateFunctionCommand({
        Name: target.name,
        IfMatch: targetGet.ETag,
        FunctionConfig: { Comment: comment, Runtime: 'cloudfront-js-2.0' },
        FunctionCode: Buffer.from(buildViewerFnCode(active, target.prefix, OFFERING_IDS[offering].cookieName)),
      }));
      await client.send(new PublishFunctionCommand({ Name: target.name, IfMatch: updateResult.ETag }));
      published.push(target.name);
    }
  } catch (cfErr) {
    logger.error(`mode2: CF update failed after publishing [${published.join(', ')}]:`, cfErr.message);
    throw cfErr;
  }
  return published;
}

/** Turns an offering's Mode 2 on with a new queue, or gives the queue already on new settings; returns { queueId, functionNames, publishedAt }. */
async function activateMode2({ offering = DAYUSE, batchSize, releaseIntervalSeconds, releaseMode, firstReleaseAt, autoOffAt, scheduleId }) {
  const targets = getTargets(offering);
  const activeQueueId = await getActiveMode2QueueId(offering);
  const activeMeta = activeQueueId ? await getQueueMeta(activeQueueId) : null;
  // A pointer to a closed queue is left by an off that failed partway; it names no live queue.
  const live = activeMeta && activeMeta.queueStatus !== 'closed';
  const queueId = live ? activeQueueId : newMode2QueueId(offering);
  const now = Math.floor(Date.now() / 1000);

  // A queue that is already on keeps its entries, so it keeps its counters too.
  const previousMeta = live ? activeMeta : null;

  await putQueueMeta({
    pk: queueId,
    sk: 'META',
    queueStatus: 'releasing',
    batchSize,
    releaseIntervalSeconds,
    releaseMode,
    ...(firstReleaseAt && { firstReleaseAt }),
    autoOffAt,
    ...(scheduleId && { scheduleId }),
    lastReleasedAt: previousMeta?.lastReleasedAt ?? 0,
    totalEntries: previousMeta?.totalEntries ?? 0,
    admittedCount: previousMeta?.admittedCount ?? 0,
    abandonedCount: previousMeta?.abandonedCount ?? 0,
    facilityKey: OFFERING_IDS[offering].mode2FacilityKey,
    openingTime: previousMeta?.openingTime ?? new Date().toISOString(), // used by join handler for TTL calc
    createdAt: previousMeta?.createdAt ?? now,
    updatedAt: now,
  });
  await setActiveMode2QueueId(queueId);
  logger.info(`${offering} Mode 2 queue created: ${queueId} (batchSize=${batchSize}, interval=${releaseIntervalSeconds}s, releaseMode=${releaseMode}, autoOffAt=${autoOffAt}${scheduleId ? `, scheduleId=${scheduleId}` : ''})`);

  // Written before the gate so it never serves without a queue; a CloudFront failure undoes it.
  let functionNames;
  try {
    functionNames = await publishViewerFunctions(targets, true, queueId, offering);
  } catch (cfErr) {
    // Undo only what this call changed: a queue that was already live keeps
    // running on its previous settings; a queue this call opened is closed again.
    if (live && previousMeta?.queueStatus === 'releasing') {
      await putQueueMeta(previousMeta).catch(e =>
        logger.error('mode2: failed to restore the live queue after CF error:', e.message)
      );
    } else {
      await updateQueueMetaStatus(queueId, 'closed').catch(e =>
        logger.error('mode2: failed to undo DynamoDB queue after CF error:', e.message)
      );
      // A retry opens another queue, so nothing would reach anyone who joined this one meanwhile.
      await releaseWaitingUsers(queueId, now).catch(e =>
        logger.error(`mode2: failed to release the users waiting in ${queueId} after CF error:`, e.message)
      );
      // Point back at the earlier queue, if any, so an unfinished off is still retried.
      const restorePointer = live ? Promise.resolve()
        : activeQueueId ? setActiveMode2QueueId(activeQueueId) : clearActiveMode2QueueId(offering);
      await restorePointer.catch(e =>
        logger.error('mode2: failed to restore the Mode 2 pointer after CF error:', e.message)
      );
    }
    throw cfErr;
  }
  // The pointer has moved on from a queue whose off failed partway, so no retry will reach its waiting users.
  if (activeQueueId && !live) {
    await releaseWaitingUsers(activeQueueId, now).catch(e =>
      logger.error(`mode2: failed to release the users still waiting in ${activeQueueId}:`, e.message)
    );
  }
  await notifyWaitingRoomChanged({ offering, id: queueId });
  return { queueId, functionNames, publishedAt: now };
}

/** Abandons everyone still waiting in a closed queue, tells their pages and drops their connections. Returns how many. */
async function releaseWaitingUsers(queueId, now) {
  const { entries, abandonedCount } = await abandonActiveEntries(queueId, now);
  const endpoint = process.env.WEBSOCKET_MANAGEMENT_ENDPOINT;
  if (endpoint && entries.length > 0) {
    const {
      ApiGatewayManagementApiClient,
      PostToConnectionCommand,
      DeleteConnectionCommand,
    } = require('@aws-sdk/client-apigatewaymanagementapi');
    const wsClient = new ApiGatewayManagementApiClient({ endpoint });
    const closedMsg = Buffer.from(JSON.stringify({ type: 'queueClosed' }));
    for (const entry of entries) {
      if (!entry.connectionId) continue;
      try {
        await wsClient.send(new PostToConnectionCommand({ ConnectionId: entry.connectionId, Data: closedMsg }));
      } catch (err) {
        logger.warn(`Could not push queueClosed to ${entry.connectionId}: ${describeError(err)}`);
      }
      try {
        await wsClient.send(new DeleteConnectionCommand({ ConnectionId: entry.connectionId }));
      } catch (err) {
        logger.warn(`Could not delete connection ${entry.connectionId}: ${describeError(err)}`);
      }
    }
  }
  return abandonedCount;
}

/** Turns an offering's Mode 2 off: closes its releasing Mode 2 queues, tells waiting users, publishes the pass-through. */
async function deactivateMode2(offering = DAYUSE) {
  const targets = getTargets(offering);
  const activeQueueId = await getActiveMode2QueueId(offering);
  const now = Math.floor(Date.now() / 1000);

  // Every releasing Mode 2 queue of this offering (one orphaned by an earlier failed toggle too), plus
  // the pointer's even when closed, so a retry after a partial failure still tells its users.
  const releasingQueues = await scanQueuesByStatus('releasing');
  const prefix = mode2QueuePrefix(offering);
  const mode2QueueIds = [...new Set([
    ...releasingQueues.map(q => q.pk).filter(pk => pk && pk.startsWith(prefix)),
    ...(activeQueueId ? [activeQueueId] : []),
  ])];
  await Promise.all(mode2QueueIds.map(pk => updateQueueMetaStatus(pk, 'closed')));

  // The gate is about to open, so tell waiting users to bypass rather than wait
  // for a release that never comes (as close-queue.js does).
  let releasedCount = 0;
  for (const pk of mode2QueueIds) {
    releasedCount += await releaseWaitingUsers(pk, now);
  }

  const functionNames = await publishViewerFunctions(targets, false, activeQueueId, offering);

  // Cleared last, so a failure before here leaves the pointer for the scheduler to retry the off.
  await clearActiveMode2QueueId(offering);
  logger.info(`${offering} Mode 2 deactivated: closed ${mode2QueueIds.length} queue(s), released ${releasedCount} waiting user(s)`);
  await notifyWaitingRoomChanged({ offering, id: activeQueueId ?? offering });
  return { queueId: activeQueueId, functionNames, publishedAt: now };
}

module.exports = {
  STAY_ON_MIN_MINUTES,
  STAY_ON_MAX_MINUTES,
  activateMode2,
  deactivateMode2,
  autoOffAtFrom,
  autoOffMs,
  parseBatchSettings,
  parseStayOnMinutes,
};
