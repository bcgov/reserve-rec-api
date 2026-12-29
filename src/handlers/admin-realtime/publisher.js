const { logger } = require('/opt/base');
const dynamodb = require('/opt/dynamodb');
const { TOPICS } = require('./topics');
const { publish, subscribers } = require('./publish');

// Table name -> source name, set by the stack for every stream this consumer reads.
const SOURCE_BY_TABLE = JSON.parse(process.env.REALTIME_SOURCES);

// arn:aws:dynamodb:<region>:<account>:table/<name>/stream/<label>
const tableOf = (eventSourceARN) => eventSourceARN?.split(':')[5]?.split('/')[1];

const atOf = (record) => {
  const approxSeconds = record.dynamodb?.ApproximateCreationDateTime;
  return approxSeconds ? approxSeconds * 1000 : Date.now();
};

function logFailure(record, err) {
  // Logged per failed attempt: each stream retry of the same record counts again.
  logger.error('event=realtime_publish_failed', {
    eventID: record.eventID,
    sequenceNumber: record.dynamodb?.SequenceNumber,
    error: err?.name,
    message: err?.message,
  });
}

// `pending` holds coalescing topics' latest event per id, with the index of the first record not yet sent for it.
async function publishRecord(record, source, index, pending) {
  for (const [topic, def] of Object.entries(TOPICS)) {
    if (def.source !== source) continue;
    if (def.coalesce) {
      const event = await def.resolve(record, dynamodb);
      if (!event) continue;
      if (!pending.has(topic)) pending.set(topic, new Map());
      const byId = pending.get(topic);
      byId.set(event.id, { event: { ...event, at: atOf(record) }, first: byId.get(event.id)?.first ?? index });
      continue;
    }
    // Checked first so records cost no source-table reads while nobody is subscribed.
    const ids = await subscribers(topic);
    if (!ids.length) continue;

    const event = await def.resolve(record, dynamodb);
    if (!event) continue;

    await publish(topic, { ...event, at: atOf(record) }, ids);
  }
}

// Sends each pending event; returns the index of the earliest record behind an event that was not sent.
async function flush(pending, records) {
  let unsent = Infinity;
  for (const [topic, byId] of pending) {
    let ids;
    try {
      ids = await subscribers(topic);
    } catch (err) {
      const first = Math.min(...[...byId.values()].map((entry) => entry.first));
      logFailure(records[first], err);
      unsent = Math.min(unsent, first);
      continue;
    }
    if (!ids.length) continue;
    for (const { event, first } of byId.values()) {
      try {
        await publish(topic, event, ids);
      } catch (err) {
        logFailure(records[first], err);
        unsent = Math.min(unsent, first);
      }
    }
  }
  return unsent;
}

// Stops at the first failed record: the stream retries from the lowest failed sequence
// number, so publishing the records after it now would only duplicate those messages.
exports.handler = async (event) => {
  const records = event?.Records ?? [];
  const pending = new Map();
  let failed = Infinity;
  for (const [index, record] of records.entries()) {
    const table = tableOf(record.eventSourceARN);
    const source = Object.hasOwn(SOURCE_BY_TABLE, table) ? SOURCE_BY_TABLE[table] : undefined;
    if (!source) {
      logger.warn('Realtime publisher skipped a record from an unmapped table', { table, eventID: record.eventID });
      continue;
    }
    try {
      await publishRecord(record, source, index, pending);
    } catch (err) {
      logFailure(record, err);
      failed = index;
      break;
    }
  }
  failed = Math.min(failed, await flush(pending, records));
  return { batchItemFailures: failed === Infinity ? [] : [{ itemIdentifier: records[failed].dynamodb?.SequenceNumber }] };
};
