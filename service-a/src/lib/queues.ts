// BullMQ queue handles and producer helpers. One shared connection, one
// place that owns queue names and default retry policy.
import { Queue } from 'bullmq';
import { createRedis } from './redis.js';
import { assertValid } from './schemas.js';

export const QUEUE_NAMES = {
  tryon: 'tryon',
  notifications: 'notifications',
  sideEffects: 'order-side-effects',
  // Terminal parking lot for jobs that exhausted retries — inspected by a
  // human, not consumed. Failed jobs are ALSO kept in their origin queue's
  // failed set; the DLQ gives one aggregated, queryable place.
  deadLetter: 'dead-letter',
} as const;

// BullMQ recommends a dedicated connection for Queue instances.
const connection = createRedis();

// Retry policy: 5 attempts with exponential backoff starting at 5s
// (5s/10s/20s/40s) — long enough for transient outages to clear, short
// enough that a stuck job surfaces in minutes. After the last attempt the
// consumer-side dead-letter hook parks the job.
const defaultJobOptions = {
  attempts: 5,
  backoff: { type: 'exponential' as const, delay: 5_000 },
  removeOnComplete: { count: 1000 },
  removeOnFail: false as const,
};

export const tryonQueue = new Queue(QUEUE_NAMES.tryon, { connection, defaultJobOptions });
export const notificationsQueue = new Queue(QUEUE_NAMES.notifications, {
  connection,
  defaultJobOptions,
});
export const sideEffectsQueue = new Queue(QUEUE_NAMES.sideEffects, {
  connection,
  defaultJobOptions,
});
export const deadLetterQueue = new Queue(QUEUE_NAMES.deadLetter, { connection });

/** Enqueue a schema-validated notification request. `jobId` dedups retries. */
export async function enqueueNotification(payload: unknown, jobId: string): Promise<void> {
  assertValid('notification', payload);
  await notificationsQueue.add('notify', payload, { jobId });
}

/** Enqueue a schema-validated order side effect. */
export async function enqueueSideEffect(payload: unknown, jobId: string): Promise<void> {
  assertValid('order-side-effect', payload);
  await sideEffectsQueue.add('side-effect', payload, { jobId });
}

/** Enqueue a schema-validated try-on job for Service B. */
export async function enqueueTryonJob(payload: unknown, jobId: string): Promise<void> {
  assertValid('tryon-job', payload);
  await tryonQueue.add('tryon', payload, { jobId });
}

/** Close all queue handles (graceful shutdown). */
export async function closeQueues(): Promise<void> {
  await Promise.allSettled([
    tryonQueue.close(),
    notificationsQueue.close(),
    sideEffectsQueue.close(),
    deadLetterQueue.close(),
    connection.quit(),
  ]);
}
