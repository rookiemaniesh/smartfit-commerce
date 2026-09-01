// HTTP entrypoint. Graceful shutdown: on SIGTERM/SIGINT stop accepting new
// connections, let in-flight requests finish, then close DB/Redis handles —
// so a rolling deploy never kills a request (or a payment) mid-flight.
import { buildApp } from './app.js';
import { config } from '../config.js';
import { logger } from '../lib/logger.js';
import { pool } from '../lib/db.js';
import { redis } from '../lib/redis.js';
import { closeQueues } from '../lib/queues.js';

const app = buildApp();
const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'service-a API listening');
});

/** Drain connections and exit; forced after a 10s deadline. */
async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'shutting down');
  // Hard deadline: if a connection refuses to drain, exit anyway rather
  // than hanging the deploy.
  const deadline = setTimeout(() => process.exit(1), 10_000);
  deadline.unref();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await Promise.allSettled([closeQueues(), pool.end(), redis.quit()]);
  logger.info('shutdown complete');
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
