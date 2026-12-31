'use strict';

const {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
  DeleteItemCommand,
  QueryCommand,
  ScanCommand,
  BatchWriteItemCommand,
  ConditionalCheckFailedException,
} = require('@aws-sdk/client-dynamodb');
const { marshall, unmarshall } = require('@aws-sdk/util-dynamodb');
const { DAYUSE, OFFERING_IDS, queueOffering } = require('./offerings');

const TABLE_NAME = process.env.WAITING_ROOM_TABLE_NAME;
const REGION = process.env.AWS_REGION || 'ca-central-1';

// Lazy-initialized client
let _client;
function getClient() {
  if (!_client) {
    _client = new DynamoDBClient({ region: REGION });
  }
  return _client;
}

// ─── Key helpers ──────────────────────────────────────────────────────────────

function buildQueueId(collectionId, activityType, activityId, startDate) {
  return `QUEUE#${collectionId}#${activityType}#${activityId}#${startDate}`;
}

function buildMetaSk() {
  return 'META';
}

function buildEntrySk(userId) {
  return `ENTRY#${userId}`;
}

// ─── Queue Meta operations ────────────────────────────────────────────────────

/**
 * Reads a Queue Meta record.
 */
async function getQueueMeta(queueId) {
  const result = await getClient().send(new GetItemCommand({
    TableName: TABLE_NAME,
    Key: marshall({ pk: queueId, sk: buildMetaSk() }),
  }));
  return result.Item ? unmarshall(result.Item) : null;
}

/**
 * Creates a Queue Meta record. Fails if it already exists.
 */
async function createQueueMeta(item) {
  await getClient().send(new PutItemCommand({
    TableName: TABLE_NAME,
    Item: marshall(item),
    ConditionExpression: 'attribute_not_exists(pk)',
  }));
}

/**
 * Creates or overwrites a Queue Meta record (unconditional).
 * Used to give a Mode 2 queue that is already on new settings without a condition error.
 */
async function putQueueMeta(item) {
  await getClient().send(new PutItemCommand({
    TableName: TABLE_NAME,
    Item: marshall(item),
  }));
}

/**
 * Updates lastReleasedAt on a Queue Meta record.
 * Called by the Release Lambda after each Mode 2 batch.
 */
async function updateQueueMetaLastReleasedAt(queueId, timestamp, admittedIncrement = 0) {
  const update = admittedIncrement > 0
    ? 'SET lastReleasedAt = :ts, updatedAt = :ts ADD admittedCount :inc'
    : 'SET lastReleasedAt = :ts, updatedAt = :ts';
  const values = admittedIncrement > 0
    ? marshall({ ':ts': timestamp, ':inc': admittedIncrement })
    : marshall({ ':ts': timestamp });
  await getClient().send(new UpdateItemCommand({
    TableName: TABLE_NAME,
    Key: marshall({ pk: queueId, sk: buildMetaSk() }),
    UpdateExpression: update,
    ExpressionAttributeValues: values,
  }));
}

/**
 * Atomically increments abandonedCount on a Queue Meta record.
 */
async function incrementAbandonedCount(queueId, count) {
  await getClient().send(new UpdateItemCommand({
    TableName: TABLE_NAME,
    Key: marshall({ pk: queueId, sk: buildMetaSk() }),
    UpdateExpression: 'ADD abandonedCount :count',
    ExpressionAttributeValues: marshall({ ':count': count }),
  }));
}

/**
 * Atomically updates queueStatus with an optional condition on expected current status.
 *
 * @param {string} queueId
 * @param {string} newStatus
 * @param {string|null} expectedCurrentStatus - If provided, only updates if current status matches
 * @returns {boolean} true if updated, false if condition failed
 */
async function updateQueueMetaStatus(queueId, newStatus, expectedCurrentStatus = null) {
  const params = {
    TableName: TABLE_NAME,
    Key: marshall({ pk: queueId, sk: buildMetaSk() }),
    UpdateExpression: 'SET queueStatus = :newStatus, updatedAt = :now',
    ExpressionAttributeValues: marshall({
      ':newStatus': newStatus,
      ':now': Math.floor(Date.now() / 1000),
    }),
  };
  if (expectedCurrentStatus) {
    params.ConditionExpression = 'queueStatus = :expected';
    params.ExpressionAttributeValues = marshall({
      ':newStatus': newStatus,
      ':now': Math.floor(Date.now() / 1000),
      ':expected': expectedCurrentStatus,
    });
  }
  try {
    await getClient().send(new UpdateItemCommand(params));
    return true;
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Atomically increments totalEntries on the Queue Meta record.
 * Used by join handler for late joiners during randomization.
 *
 * @returns {number} New totalEntries value
 */
async function incrementQueueTotalEntries(queueId) {
  const result = await getClient().send(new UpdateItemCommand({
    TableName: TABLE_NAME,
    Key: marshall({ pk: queueId, sk: buildMetaSk() }),
    UpdateExpression: 'ADD totalEntries :one',
    ExpressionAttributeValues: marshall({ ':one': 1 }),
    ReturnValues: 'UPDATED_NEW',
  }));
  return unmarshall(result.Attributes).totalEntries;
}

/**
 * Atomically increments admittedCount with an optional ceiling check.
 * Returns false if the ceiling would be exceeded (optimistic locking for maxActiveSessions).
 *
 * @param {string} queueId
 * @param {number} batchSize - Number of users being admitted
 * @param {number} maxActiveSessions - Ceiling on concurrent admissions
 * @returns {boolean} true if succeeded, false if ceiling exceeded
 */
async function incrementAdmittedCount(queueId, batchSize, maxActiveSessions) {
  try {
    await getClient().send(new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: marshall({ pk: queueId, sk: buildMetaSk() }),
      UpdateExpression: 'ADD admittedCount :batch',
      // attribute_not_exists handles newly-created queues before any admission has occurred;
      // all createQueueMeta paths initialize admittedCount: 0 so this is defensive only.
      ConditionExpression: 'attribute_not_exists(admittedCount) OR admittedCount <= :ceiling',
      ExpressionAttributeValues: marshall({
        ':batch': batchSize,
        ':ceiling': maxActiveSessions - batchSize,
      }),
    }));
    return true;
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Atomically decrements admittedCount (floored at 0) when reverting a failed admission.
 *
 * @param {string} queueId
 * @param {number} count - Number of slots to release back
 */
async function decrementAdmittedCount(queueId, count) {
  try {
    await getClient().send(new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: marshall({ pk: queueId, sk: buildMetaSk() }),
      UpdateExpression: 'SET admittedCount = if_not_exists(admittedCount, :zero) - :count',
      ConditionExpression: 'admittedCount >= :count',
      ExpressionAttributeValues: marshall({ ':count': count, ':zero': 0 }),
    }));
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return; // already at 0, ignore
    throw err;
  }
}

// ─── Active Mode 2 pointer ─────────────────────────────────────────────────────
// One item per offering naming its active Mode 2 queue, so readers never rebuild its id from the clock.

const mode2PointerKey = offering => ({ pk: 'MODE2', sk: OFFERING_IDS[offering].mode2PointerSk });

/**
 * Returns the offering's active Mode 2 queueId, or null when its Mode 2 is off.
 */
async function getActiveMode2QueueId(offering = DAYUSE) {
  const result = await getClient().send(new GetItemCommand({
    TableName: TABLE_NAME,
    Key: marshall(mode2PointerKey(offering)),
  }));
  return result.Item ? unmarshall(result.Item).queueId : null;
}

/** Points the queue's own offering at it. */
async function setActiveMode2QueueId(queueId) {
  await getClient().send(new PutItemCommand({
    TableName: TABLE_NAME,
    Item: marshall({ ...mode2PointerKey(queueOffering(queueId)), queueId, updatedAt: Math.floor(Date.now() / 1000) }),
  }));
}

async function clearActiveMode2QueueId(offering = DAYUSE) {
  await getClient().send(new DeleteItemCommand({
    TableName: TABLE_NAME,
    Key: marshall(mode2PointerKey(offering)),
  }));
}

/**
 * Writes the pointer only when none exists. Returns false if one already does.
 */
async function restoreActiveMode2QueueId(queueId) {
  try {
    await getClient().send(new PutItemCommand({
      TableName: TABLE_NAME,
      Item: marshall({ ...mode2PointerKey(queueOffering(queueId)), queueId, updatedAt: Math.floor(Date.now() / 1000) }),
      ConditionExpression: 'attribute_not_exists(pk)',
    }));
    return true;
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

const ACTIVE_MODE2_CACHE_MS = 5000;
const activeMode2Cache = new Map();

/** The offering's active Mode 2 queue META, or null when its Mode 2 is off or its queue is closed.
 *  Every booking reads this, so answers are cached per container for 5 s; a failed read is not cached. */
async function getActiveMode2Meta(offering = DAYUSE) {
  const now = Date.now();
  const cached = activeMode2Cache.get(offering);
  if (cached && cached.expires > now) return cached.meta;
  const queueId = await getActiveMode2QueueId(offering);
  const meta = queueId ? await getQueueMeta(queueId) : null;
  const active = meta && meta.queueStatus !== 'closed' ? meta : null;
  activeMode2Cache.set(offering, { meta: active, expires: now + ACTIVE_MODE2_CACHE_MS });
  return active;
}

function clearActiveMode2Cache() {
  activeMode2Cache.clear();
}

/**
 * Claims a Mode 2 release by moving lastReleasedAt from the value the caller read
 * to now. Returns false when another release moved it first.
 */
async function claimMode2Release(queueId, readLastReleasedAt, now) {
  try {
    await getClient().send(new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: marshall({ pk: queueId, sk: buildMetaSk() }),
      UpdateExpression: 'SET lastReleasedAt = :now, updatedAt = :now',
      ConditionExpression: readLastReleasedAt
        ? 'lastReleasedAt = :read'
        : 'attribute_not_exists(lastReleasedAt) OR lastReleasedAt = :read',
      ExpressionAttributeValues: marshall({ ':now': now, ':read': readLastReleasedAt || 0 }),
    }));
    return true;
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

// ─── Mode 2 schedules (pk=MODE2SCHEDULE) and runs (pk=mode2RunPk, sk=<local date>): no sk=META or ENTRY#, so scans skip them ───
// A schedule without `offering` is day use's.

const MODE2_SCHEDULE_PK = 'MODE2SCHEDULE';
const mode2RunPk = offering => OFFERING_IDS[offering].mode2RunPk;
const MODE2_RUN_TTL_SECONDS = 30 * 24 * 60 * 60;

async function queryAll(params) {
  const items = [];
  let lastKey;
  do {
    if (lastKey) params.ExclusiveStartKey = lastKey;
    const result = await getClient().send(new QueryCommand(params));
    if (result.Items) items.push(...result.Items.map(i => unmarshall(i)));
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);
  return items;
}

const stripKeys = ({ pk, sk, ...rest }) => rest;

async function listMode2Schedules(offering = DAYUSE) {
  const items = await queryAll({
    TableName: TABLE_NAME,
    KeyConditionExpression: 'pk = :pk',
    ExpressionAttributeValues: marshall({ ':pk': MODE2_SCHEDULE_PK }),
  });
  return items.filter(s => (s.offering ?? DAYUSE) === offering).map(stripKeys);
}

async function getMode2Schedule(scheduleId) {
  const result = await getClient().send(new GetItemCommand({
    TableName: TABLE_NAME,
    Key: marshall({ pk: MODE2_SCHEDULE_PK, sk: scheduleId }),
  }));
  return result.Item ? stripKeys(unmarshall(result.Item)) : null;
}

/** Writes a schedule only if the stored one still has `expectedUpdatedAt`, or, without it, if none exists.
 *  Returns false when that condition fails. */
async function putMode2Schedule(schedule, expectedUpdatedAt = null) {
  try {
    await getClient().send(new PutItemCommand({
      TableName: TABLE_NAME,
      Item: marshall({ pk: MODE2_SCHEDULE_PK, sk: schedule.scheduleId, ...schedule }, { removeUndefinedValues: true }),
      ConditionExpression: expectedUpdatedAt ? 'updatedAt = :expected' : 'attribute_not_exists(pk)',
      ...(expectedUpdatedAt && { ExpressionAttributeValues: marshall({ ':expected': expectedUpdatedAt }) }),
    }));
    return true;
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/** Returns false when no such schedule exists. */
/** Deletes a schedule; returns the deleted schedule, or null when there was none. */
async function deleteMode2Schedule(scheduleId) {
  try {
    const result = await getClient().send(new DeleteItemCommand({
      TableName: TABLE_NAME,
      Key: marshall({ pk: MODE2_SCHEDULE_PK, sk: scheduleId }),
      ConditionExpression: 'attribute_exists(pk)',
      ReturnValues: 'ALL_OLD',
    }));
    return stripKeys(unmarshall(result.Attributes));
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return null;
    throw err;
  }
}

async function getMode2Run(date, offering = DAYUSE) {
  const result = await getClient().send(new GetItemCommand({
    TableName: TABLE_NAME,
    Key: marshall({ pk: mode2RunPk(offering), sk: date }),
  }));
  return result.Item ? stripKeys(unmarshall(result.Item)) : null;
}

/** Runs on or after `fromDate`, newest first. */
async function listMode2Runs(fromDate, offering = DAYUSE) {
  const items = await queryAll({
    TableName: TABLE_NAME,
    KeyConditionExpression: 'pk = :pk AND sk >= :from',
    ExpressionAttributeValues: marshall({ ':pk': mode2RunPk(offering), ':from': fromDate }),
    ScanIndexForward: false,
  });
  return items.map(stripKeys);
}

/** Records a date's `on` or `off` outcome ({ result, message, at }), keeping the other one. */
async function recordMode2Run(date, step, outcome, { scheduleId, queueId }, offering = DAYUSE) {
  await getClient().send(new UpdateItemCommand({
    TableName: TABLE_NAME,
    Key: marshall({ pk: mode2RunPk(offering), sk: date }),
    UpdateExpression: `SET #step = :outcome, #date = :date, scheduleId = :scheduleId, #ttl = :ttl${queueId ? ', queueId = :queueId' : ''}`,
    ExpressionAttributeNames: { '#step': step, '#date': 'date', '#ttl': 'ttl' },
    ExpressionAttributeValues: marshall({
      ':outcome': outcome,
      ':date': date,
      ':scheduleId': scheduleId,
      ':ttl': Math.floor(Date.now() / 1000) + MODE2_RUN_TTL_SECONDS,
      ...(queueId && { ':queueId': queueId }),
    }),
  }));
}

// ─── Queue Entry operations ───────────────────────────────────────────────────

/**
 * Reads a Queue Entry record.
 */
async function getQueueEntry(queueId, userId) {
  const result = await getClient().send(new GetItemCommand({
    TableName: TABLE_NAME,
    Key: marshall({ pk: queueId, sk: buildEntrySk(userId) }),
  }));
  return result.Item ? unmarshall(result.Item) : null;
}

/**
 * Creates or overwrites a Queue Entry record.
 */
async function putQueueEntry(item) {
  await getClient().send(new PutItemCommand({
    TableName: TABLE_NAME,
    Item: marshall(item),
  }));
}

/**
 * Updates a Queue Entry's status with optional condition.
 *
 * @param {string} queueId
 * @param {string} userId
 * @param {string} newStatus
 * @param {string|null} expectedStatus - If provided, only updates if current status matches
 * @param {object} extraUpdates - Additional SET expressions (attribute: value pairs)
 * @returns {boolean} true if updated, false if condition failed
 */
async function updateQueueEntryStatus(queueId, userId, newStatus, expectedStatus = null, extraUpdates = {}) {
  const setExpressions = ['#status = :newStatus', 'updatedAt = :now'];
  const attrNames = { '#status': 'status' };
  const attrValues = {
    ':newStatus': newStatus,
    ':now': Math.floor(Date.now() / 1000),
  };

  for (const [key, value] of Object.entries(extraUpdates)) {
    setExpressions.push(`#${key} = :${key}`);
    attrNames[`#${key}`] = key;
    attrValues[`:${key}`] = value;
  }

  const params = {
    TableName: TABLE_NAME,
    Key: marshall({ pk: queueId, sk: buildEntrySk(userId) }),
    UpdateExpression: `SET ${setExpressions.join(', ')}`,
    ExpressionAttributeNames: attrNames,
    ExpressionAttributeValues: marshall(attrValues),
  };

  if (expectedStatus) {
    params.ConditionExpression = '#status = :expected';
    params.ExpressionAttributeValues = marshall({
      ...attrValues,
      ':expected': expectedStatus,
    });
  }

  try {
    await getClient().send(new UpdateItemCommand(params));
    return true;
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Sets randomOrder on a waiting entry that has none. Returns false if the entry
 * left 'waiting' or another release already ordered it.
 */
async function setEntryRandomOrder(queueId, userId, randomOrder) {
  try {
    await getClient().send(new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: marshall({ pk: queueId, sk: buildEntrySk(userId) }),
      UpdateExpression: 'SET randomOrder = :order, updatedAt = :now',
      ConditionExpression: '#status = :waiting AND attribute_not_exists(randomOrder)',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: marshall({ ':order': randomOrder, ':now': Math.floor(Date.now() / 1000), ':waiting': 'waiting' }),
    }));
    return true;
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Sets an entry to 'abandoned' status (used when user joins a new queue).
 */
async function abandonQueueEntry(queueId, userId) {
  return updateQueueEntryStatus(queueId, userId, 'abandoned', null, {
    abandonedAt: Math.floor(Date.now() / 1000),
  });
}

/**
 * Sets disconnectedAt only while the entry still holds this connection, so a late $disconnect
 * from a replaced socket cannot mark a connected user as gone. Returns false when it did nothing.
 */
async function setDisconnectedAt(queueId, userId, connectionId) {
  try {
    await getClient().send(new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: marshall({ pk: queueId, sk: buildEntrySk(userId) }),
      UpdateExpression: 'SET disconnectedAt = :now',
      ConditionExpression: 'connectionId = :cid',
      ExpressionAttributeValues: marshall({ ':now': Math.floor(Date.now() / 1000), ':cid': connectionId }),
    }));
    return true;
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Sets a connectionId and the tab that opened it on a Queue Entry (called by WebSocket
 * connect handler). A null tabId removes any stored one.
 */
async function setConnectionId(queueId, userId, connectionId, tabId = null) {
  const values = { ':cid': connectionId };
  if (tabId) values[':tab'] = tabId;
  await getClient().send(new UpdateItemCommand({
    TableName: TABLE_NAME,
    Key: marshall({ pk: queueId, sk: buildEntrySk(userId) }),
    UpdateExpression: tabId
      ? 'SET connectionId = :cid, tabId = :tab REMOVE disconnectedAt'
      : 'SET connectionId = :cid REMOVE disconnectedAt, tabId',
    ExpressionAttributeValues: marshall(values),
  }));
}

/**
 * Stores a claim's admission id while the entry is still admitting or admitted.
 * Returns false when the entry has left those statuses.
 */
async function setAdmissionId(queueId, userId, admissionId) {
  try {
    await getClient().send(new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: marshall({ pk: queueId, sk: buildEntrySk(userId) }),
      UpdateExpression: 'SET admissionId = :aid, updatedAt = :now',
      ConditionExpression: '#status IN (:admitted, :admitting)',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: marshall({
        ':aid': admissionId,
        ':now': Math.floor(Date.now() / 1000),
        ':admitted': 'admitted',
        ':admitting': 'admitting',
      }),
    }));
    return true;
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Sets an entry to 'admitting' with the admission token.
 * Used by Release Lambda (phase 1 of two-phase admission).
 */
async function setEntryAdmitting(queueId, userId, admissionToken, admissionExpiry) {
  return updateQueueEntryStatus(queueId, userId, 'admitting', 'waiting', {
    admissionToken,
    admissionExpiry,
    admittedAt: Math.floor(Date.now() / 1000),
  });
}

/**
 * Sets an entry from 'admitting' to 'admitted'.
 * Used by Release Lambda after successful WebSocket push.
 */
async function setEntryAdmitted(queueId, userId) {
  return updateQueueEntryStatus(queueId, userId, 'admitted', 'admitting');
}

// ─── Query operations ─────────────────────────────────────────────────────────

/**
 * Queries all entries for a queue with optional status filter.
 *
 * @param {string} queueId
 * @param {object} options
 * @param {string[]} [options.statuses] - Filter by these statuses
 * @param {string[]} [options.projection] - Projection expression attributes
 * @returns {Promise<object[]>} Array of items
 */
async function queryQueueEntries(queueId, options = {}) {
  const { statuses } = options;

  const params = {
    TableName: TABLE_NAME,
    KeyConditionExpression: 'pk = :pk AND begins_with(sk, :entryPrefix)',
    ExpressionAttributeValues: marshall({
      ':pk': queueId,
      ':entryPrefix': 'ENTRY#',
    }),
  };

  if (statuses && statuses.length > 0) {
    const statusPlaceholders = statuses.map((_, i) => `:s${i}`);
    params.FilterExpression = `#status IN (${statusPlaceholders.join(', ')})`;
    params.ExpressionAttributeNames = { '#status': 'status' };
    for (let i = 0; i < statuses.length; i++) {
      params.ExpressionAttributeValues[`:s${i}`] = { S: statuses[i] };
    }
  }

  const items = [];
  let lastKey;
  do {
    if (lastKey) params.ExclusiveStartKey = lastKey;
    const result = await getClient().send(new QueryCommand(params));
    if (result.Items) items.push(...result.Items.map(i => unmarshall(i)));
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);

  return items;
}

/**
 * Queries entries for a user across all queues via the userId GSI.
 * Used for one-queue-at-a-time enforcement.
 *
 * @param {string} userId
 * @param {string[]} activeStatuses - Only return entries with these statuses
 * @returns {Promise<object[]>}
 */
async function queryEntriesByUserId(userId, activeStatuses = ['waiting', 'admitting', 'admitted']) {
  const statusPlaceholders = activeStatuses.map((_, i) => `:s${i}`);

  const params = {
    TableName: TABLE_NAME,
    IndexName: 'userId-index',
    KeyConditionExpression: 'userId = :sub',
    FilterExpression: `#status IN (${statusPlaceholders.join(', ')})`,
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: marshall({ ':sub': userId }),
  };
  for (let i = 0; i < activeStatuses.length; i++) {
    params.ExpressionAttributeValues[`:s${i}`] = { S: activeStatuses[i] };
  }

  const items = [];
  let lastKey;
  do {
    if (lastKey) params.ExclusiveStartKey = lastKey;
    const result = await getClient().send(new QueryCommand(params));
    if (result.Items) items.push(...result.Items.map(i => unmarshall(i)));
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);

  return items;
}

/**
 * Queries entries for a client IP in a specific queue via the clientIp GSI.
 * Used for per-IP fairness limit enforcement.
 *
 * @param {string} clientIp
 * @param {string} queueId - Filter by this queue's pk value
 * @returns {Promise<object[]>}
 */
async function queryEntriesByClientIp(clientIp, queueId) {
  const params = {
    TableName: TABLE_NAME,
    IndexName: 'clientIp-index',
    KeyConditionExpression: 'clientIp = :ip AND pk = :queueId',
    FilterExpression: '#status IN (:s0, :s1, :s2)',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: marshall({
      ':ip': clientIp,
      ':queueId': queueId,
      ':s0': 'waiting',
      ':s1': 'admitting',
      ':s2': 'admitted',
    }),
  };

  const items = [];
  let lastKey;
  do {
    if (lastKey) params.ExclusiveStartKey = lastKey;
    const result = await getClient().send(new QueryCommand(params));
    if (result.Items) items.push(...result.Items.map(i => unmarshall(i)));
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);

  return items;
}

/**
 * Scans for Queue Meta records with a specific queueStatus.
 * Used by Queue Monitor Lambda.
 *
 * @param {string} status - e.g. 'pre-open', 'releasing', 'randomizing'
 * @returns {Promise<object[]>}
 */
async function scanQueuesByStatus(status) {
  const params = {
    TableName: TABLE_NAME,
    FilterExpression: 'sk = :meta AND queueStatus = :status',
    ExpressionAttributeValues: marshall({
      ':meta': 'META',
      ':status': status,
    }),
  };

  const items = [];
  let lastKey;
  do {
    if (lastKey) params.ExclusiveStartKey = lastKey;
    const result = await getClient().send(new ScanCommand(params));
    if (result.Items) items.push(...result.Items.map(i => unmarshall(i)));
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);

  return items;
}

/**
 * Scans for Queue Entry records matching a status with an expired condition.
 * Used by Cleanup Lambda.
 *
 * @param {string} status
 * @param {string} [expiredAttr] - Attribute to check for expiry (e.g. 'admissionExpiry', 'disconnectedAt')
 * @param {number} [expiryThreshold] - Unix timestamp threshold
 * @returns {Promise<object[]>}
 */
async function scanExpiredEntries(status, expiredAttr = null, expiryThreshold = null) {
  let filterExpr = 'begins_with(sk, :entryPrefix) AND #status = :status';
  const attrNames = { '#status': 'status' };
  const attrValues = {
    ':entryPrefix': 'ENTRY#',
    ':status': status,
  };

  if (expiredAttr && expiryThreshold != null) {
    filterExpr += ` AND #${expiredAttr} < :threshold`;
    attrNames[`#${expiredAttr}`] = expiredAttr;
    attrValues[':threshold'] = expiryThreshold;
  }

  const params = {
    TableName: TABLE_NAME,
    FilterExpression: filterExpr,
    ExpressionAttributeNames: attrNames,
    ExpressionAttributeValues: marshall(attrValues),
  };

  const items = [];
  let lastKey;
  do {
    if (lastKey) params.ExclusiveStartKey = lastKey;
    const result = await getClient().send(new ScanCommand(params));
    if (result.Items) items.push(...result.Items.map(i => unmarshall(i)));
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);

  return items;
}

// ─── Connection records (pk=CONN#{connectionId}, sk=META) ─────────────────────
// Used to look up (queueId, userId) in the $disconnect handler.

/**
 * Writes a connection record mapping connectionId → (queueId, userId).
 * Called by the WebSocket $connect handler. TTL defaults to 1 hour.
 */
async function putConnectionRecord(connectionId, queueId, userId, ttlSeconds = 3600) {
  await getClient().send(new PutItemCommand({
    TableName: TABLE_NAME,
    Item: marshall({
      pk: `CONN#${connectionId}`,
      sk: 'META',
      queueId,
      userId,
      ttl: Math.floor(Date.now() / 1000) + ttlSeconds,
    }),
  }));
}

/**
 * Reads a connection record by connectionId.
 * Returns { queueId, userId } or null.
 */
async function getConnectionRecord(connectionId) {
  const result = await getClient().send(new GetItemCommand({
    TableName: TABLE_NAME,
    Key: marshall({ pk: `CONN#${connectionId}`, sk: 'META' }),
  }));
  return result.Item ? unmarshall(result.Item) : null;
}

/**
 * Deletes a connection record. Called by the $disconnect handler after recording disconnectedAt.
 */
async function deleteConnectionRecord(connectionId) {
  await getClient().send(new DeleteItemCommand({
    TableName: TABLE_NAME,
    Key: marshall({ pk: `CONN#${connectionId}`, sk: 'META' }),
  }));
}

/**
 * Scans for all Queue Meta records (all queueStatus values).
 * Used by the admin list-queues handler.
 *
 * @returns {Promise<object[]>}
 */
async function scanAllQueueMetas() {
  const params = {
    TableName: TABLE_NAME,
    FilterExpression: 'sk = :meta AND begins_with(pk, :queuePrefix)',
    ExpressionAttributeValues: marshall({
      ':meta': 'META',
      ':queuePrefix': 'QUEUE#',
    }),
  };

  const items = [];
  let lastKey;
  do {
    if (lastKey) params.ExclusiveStartKey = lastKey;
    const result = await getClient().send(new ScanCommand(params));
    if (result.Items) items.push(...result.Items.map(i => unmarshall(i)));
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);

  return items;
}

/**
 * Deletes a Queue Meta record.
 *
 * @param {string} queueId
 */
async function deleteQueueMeta(queueId) {
  await getClient().send(new DeleteItemCommand({
    TableName: TABLE_NAME,
    Key: marshall({ pk: queueId, sk: 'META' }),
  }));
}

/**
 * Batch-deletes an array of items by their { pk, sk } keys.
 * Used by admin delete-queue handler to remove all entries.
 *
 * @param {Array<{pk: string, sk: string}>} keys
 */
async function batchDeleteItems(keys) {
  const CHUNK_SIZE = 25;
  for (let i = 0; i < keys.length; i += CHUNK_SIZE) {
    const chunk = keys.slice(i, i + CHUNK_SIZE);
    const requests = chunk.map(({ pk, sk }) => ({
      DeleteRequest: { Key: marshall({ pk, sk }) },
    }));
    let remaining = { RequestItems: { [TABLE_NAME]: requests } };
    for (let attempts = 0; attempts < 5; attempts++) {
      const result = await getClient().send(new BatchWriteItemCommand(remaining));
      const unprocessed = result.UnprocessedItems?.[TABLE_NAME];
      if (!unprocessed || unprocessed.length === 0) break;
      remaining = { RequestItems: { [TABLE_NAME]: unprocessed } };
      await new Promise(resolve => setTimeout(resolve, 100 * (attempts + 1)));
    }
  }
}

/**
 * Batch-writes an array of Queue Entry items (used by Randomizer to write randomOrder back).
 * Items should be fully formed DynamoDB item objects (unmarshalled).
 *
 * @param {object[]} items
 */
async function batchWriteEntries(items) {
  const CHUNK_SIZE = 25; // DynamoDB max
  for (let i = 0; i < items.length; i += CHUNK_SIZE) {
    const chunk = items.slice(i, i + CHUNK_SIZE);
    const requests = chunk.map(item => ({
      PutRequest: { Item: marshall(item, { removeUndefinedValues: true }) },
    }));
    let remaining = {
      RequestItems: { [TABLE_NAME]: requests },
    };
    // Retry on UnprocessedItems
    let allWritten = false;
    for (let attempts = 0; attempts < 5; attempts++) {
      const result = await getClient().send(new BatchWriteItemCommand(remaining));
      const unprocessed = result.UnprocessedItems?.[TABLE_NAME];
      if (!unprocessed || unprocessed.length === 0) { allWritten = true; break; }
      remaining = { RequestItems: { [TABLE_NAME]: unprocessed } };
      await new Promise(resolve => setTimeout(resolve, 100 * (attempts + 1)));
    }
    if (!allWritten) {
      const leftover = remaining.RequestItems[TABLE_NAME].length;
      throw new Error(`batchWriteEntries: ${leftover} item(s) still unprocessed after 5 retries`);
    }
  }
}

module.exports = {
  TABLE_NAME,
  buildQueueId,
  buildEntrySk,
  // Queue Meta
  getQueueMeta,
  createQueueMeta,
  putQueueMeta,
  updateQueueMetaStatus,
  updateQueueMetaLastReleasedAt,
  incrementQueueTotalEntries,
  incrementAdmittedCount,
  decrementAdmittedCount,
  incrementAbandonedCount,
  deleteQueueMeta,
  // Active Mode 2 pointer
  getActiveMode2QueueId,
  setActiveMode2QueueId,
  clearActiveMode2QueueId,
  restoreActiveMode2QueueId,
  getActiveMode2Meta,
  clearActiveMode2Cache,
  claimMode2Release,
  // Mode 2 schedules and runs
  listMode2Schedules,
  getMode2Schedule,
  putMode2Schedule,
  deleteMode2Schedule,
  getMode2Run,
  listMode2Runs,
  recordMode2Run,
  // Queue Entry
  getQueueEntry,
  putQueueEntry,
  updateQueueEntryStatus,
  setEntryRandomOrder,
  abandonQueueEntry,
  setDisconnectedAt,
  setConnectionId,
  setAdmissionId,
  setEntryAdmitting,
  setEntryAdmitted,
  // Queries
  queryQueueEntries,
  queryEntriesByUserId,
  queryEntriesByClientIp,
  // Scans
  scanQueuesByStatus,
  scanAllQueueMetas,
  scanExpiredEntries,
  // Batch
  batchWriteEntries,
  batchDeleteItems,
  // Connection records (WebSocket)
  putConnectionRecord,
  getConnectionRecord,
  deleteConnectionRecord,
};
