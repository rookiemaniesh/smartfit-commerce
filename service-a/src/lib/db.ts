// Shared Postgres pool plus a small transaction helper. Business logic that
// must be atomic (order creation + stock reservation + outbox insert) runs
// inside withTransaction so a thrown error rolls everything back together.
import pg from 'pg';
import { config } from '../config.js';
import { logger } from './logger.js';

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 10,
  // Fail fast instead of queueing forever when the DB is unreachable — a
  // hung request is worse than a clear 500/503.
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  // Idle-client errors (e.g. server restart) must not crash the process.
  logger.error({ err }, 'postgres pool error');
});

/**
 * Run `fn` inside a transaction: BEGIN, then COMMIT on success or ROLLBACK
 * on any throw. The same client is reused for every query inside so row
 * locks (SELECT ... FOR UPDATE) are held until the transaction ends.
 */
export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    // Rollback failures are swallowed deliberately: the original error is
    // the one worth surfacing, and the connection is discarded anyway.
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Type alias so domain modules can accept "pool or transaction client". */
export type Queryable = pg.Pool | pg.PoolClient;
