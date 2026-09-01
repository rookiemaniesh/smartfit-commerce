// Consumer for the notifications queue. Missing SMTP configuration is a
// deployment state, not a transient fault — those jobs fail as
// UnrecoverableError (straight to the failed set/DLQ, visible, replayable
// after configuring) instead of burning five retries.
import { UnrecoverableError, Worker, type Job } from 'bullmq';
import { logger } from '../lib/logger.js';
import { createRedis } from '../lib/redis.js';
import { assertValid } from '../lib/schemas.js';
import { QUEUE_NAMES } from '../lib/queues.js';
import { dispatchNotification, type NotificationPayload } from '../domain/notifications/service.js';

/** Start the notifications worker. */
export function startNotificationsWorker(): Worker {
  const worker = new Worker(
    QUEUE_NAMES.notifications,
    async (job: Job) => {
      assertValid('notification', job.data);
      const payload = job.data as NotificationPayload;
      const log = logger.child({ correlationId: payload.correlation_id, jobId: job.id });
      try {
        await dispatchNotification(payload);
        log.info({ template: payload.template }, 'notification dispatched');
      } catch (err) {
        if ((err as { code?: string }).code === 'CONFIG_MISSING') {
          throw new UnrecoverableError((err as Error).message);
        }
        throw err;
      }
    },
    { connection: createRedis(), concurrency: 5 },
  );
  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err: err.message }, 'notification job failed');
  });
  return worker;
}
