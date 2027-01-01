'use strict';

const { logger } = require('/opt/base');
const { queryQueueEntries, updateQueueEntryStatus, incrementAbandonedCount } = require('./dynamodb');

/**
 * Abandons everyone still waiting in a queue that is closing and adds them to its abandonedCount.
 * An entry that changed status since it was read is left alone, so nobody is counted twice.
 * Returns { entries, abandonedCount }, where entries is everyone to tell that the queue closed.
 */
async function abandonActiveEntries(queueId, now) {
  const entries = await queryQueueEntries(queueId, { statuses: ['waiting', 'admitting'] });
  let abandonedCount = 0;
  try {
    for (const entry of entries) {
      if (await updateQueueEntryStatus(entry.pk, entry.userId, 'abandoned', entry.status, { abandonedAt: now })) {
        abandonedCount++;
      }
    }
  } finally {
    // Also after a partial failure: a retry only sees the entries that are left.
    if (abandonedCount > 0) {
      await incrementAbandonedCount(queueId, abandonedCount).catch(err =>
        logger.error(`Could not add ${abandonedCount} to abandonedCount of ${queueId}:`, err.message)
      );
    }
  }
  return { entries, abandonedCount };
}

module.exports = { abandonActiveEntries };
