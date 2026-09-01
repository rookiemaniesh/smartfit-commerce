// Worker process entrypoint: outbox publisher + queue consumers. Separate
// from the API process so background load and HTTP traffic scale and fail
// independently (same image, different command in docker-compose).
import { logger } from '../lib/logger.js';
import { pool } from '../lib/db.js';
import { closeQueues } from '../lib/queues.js';
import { startPublisher } from '../domain/outbox/publisher.js';
import { startSideEffectsWorker } from './sideEffects.js';
import { startNotificationsWorker } from './notifications.js';
import { attachDeadLetter } from './deadLetter.js';
import { QUEUE_NAMES } from '../lib/queues.js';
import { instrumentWorker, startMetricsServer } from './metrics.js';
import { config } from '../config.js';

logger.info('service-a worker starting');
const stopPublisher = startPublisher();
const sideEffectsWorker = startSideEffectsWorker();
attachDeadLetter(sideEffectsWorker, QUEUE_NAMES.sideEffects);
const notificationsWorker = startNotificationsWorker();
attachDeadLetter(notificationsWorker, QUEUE_NAMES.notifications);
instrumentWorker(sideEffectsWorker, QUEUE_NAMES.sideEffects);
instrumentWorker(notificationsWorker, QUEUE_NAMES.notifications);
const closeMetrics = startMetricsServer(config.METRICS_PORT);

/**
 * Graceful shutdown: stop claiming new work, let in-flight jobs finish
 * (worker.close() waits for active jobs), then release connections.
 */
async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'worker shutting down');
  const deadline = setTimeout(() => process.exit(1), 15_000);
  deadline.unref();
  await stopPublisher();
  await closeMetrics();
  await Promise.allSettled([sideEffectsWorker.close(), notificationsWorker.close()]);
  await Promise.allSettled([closeQueues(), pool.end()]);
  logger.info('worker shutdown complete');
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
