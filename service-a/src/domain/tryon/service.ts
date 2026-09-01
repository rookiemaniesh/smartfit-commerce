// Service A's half of the try-on flow: create job rows, enqueue for
// Service B, read status. The GenAI call itself NEVER happens here — it
// runs in Service B via the queue, so a slow/failing model can't pin API
// request handlers.
import { pool } from '../../lib/db.js';
import { redis } from '../../lib/redis.js';
import { config } from '../../config.js';
import { NotFoundError, ServiceUnavailableError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { enqueueTryonJob } from '../../lib/queues.js';

export interface TryonJobView {
  id: string;
  product_id: string;
  status: 'queued' | 'processing' | 'succeeded' | 'failed';
  result_image_url: string | null;
  error: string | null;
  created_at: string;
}

// Worker-health result is cached briefly so a burst of triggers doesn't
// turn the health probe itself into load.
let lastHealthCheck = { at: 0, healthy: false };
const HEALTH_CACHE_MS = 5_000;

/**
 * Graceful-degradation gate: before enqueueing (and before accepting the
 * upload cost), confirm the queue backend is reachable and Service B
 * reports healthy. When degraded, the try-on endpoint fails fast with a
 * friendly 503 — the rest of the store is unaffected.
 */
export async function assertTryonAvailable(): Promise<void> {
  try {
    await redis.ping();
  } catch {
    throw new ServiceUnavailableError(
      'TRYON_UNAVAILABLE',
      'Virtual try-on is temporarily unavailable; shopping and checkout still work',
    );
  }
  const now = Date.now();
  if (now - lastHealthCheck.at < HEALTH_CACHE_MS) {
    if (lastHealthCheck.healthy) return;
    throw new ServiceUnavailableError(
      'TRYON_UNAVAILABLE',
      'Virtual try-on is temporarily unavailable; shopping and checkout still work',
    );
  }
  let healthy = false;
  try {
    const response = await fetch(config.TRYON_WORKER_HEALTH_URL, {
      signal: AbortSignal.timeout(1_500),
    });
    healthy = response.ok;
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'try-on worker health check failed');
  }
  lastHealthCheck = { at: now, healthy };
  if (!healthy) {
    throw new ServiceUnavailableError(
      'TRYON_UNAVAILABLE',
      'Virtual try-on is temporarily unavailable; shopping and checkout still work',
    );
  }
}

/**
 * Create a try-on job and hand it to Service B via the queue. Row insert
 * and enqueue are deliberately NOT outbox-mediated (unlike order events):
 * the user is present and waiting, no money moves, and the failure remedy
 * is simply "try again" — so on enqueue failure we mark the row failed and
 * return a clear 503 instead of adding outbox latency to the happy path.
 */
export async function createTryonJob(
  userId: string,
  productId: string,
  personImagePath: string,
  correlationId: string,
): Promise<TryonJobView> {
  const product = await pool.query(`SELECT image_url FROM products WHERE id = $1`, [productId]);
  if (product.rowCount === 0) throw new NotFoundError('Product');

  await assertTryonAvailable();

  const inserted = await pool.query(
    `INSERT INTO tryon_jobs (user_id, product_id, person_image_path, correlation_id)
     VALUES ($1, $2, $3, $4)
     RETURNING id, product_id, status, result_image_url, error, created_at`,
    [userId, productId, personImagePath, correlationId],
  );
  const row = inserted.rows[0];

  try {
    await enqueueTryonJob(
      {
        job_id: row.id,
        user_id: userId,
        product_id: productId,
        person_image_path: personImagePath,
        garment_image_url: product.rows[0].image_url,
        correlation_id: correlationId,
      },
      row.id,
    );
  } catch (err) {
    logger.error({ err: (err as Error).message }, 'failed to enqueue try-on job');
    await pool.query(`UPDATE tryon_jobs SET status = 'failed', error = $2 WHERE id = $1`, [
      row.id,
      'could not enqueue job',
    ]);
    throw new ServiceUnavailableError(
      'TRYON_UNAVAILABLE',
      'Virtual try-on is temporarily unavailable; please try again shortly',
    );
  }
  return toView(row);
}

/** Read one job (scoped to owner). */
export async function getTryonJob(jobId: string, userId: string): Promise<TryonJobView> {
  const result = await pool.query(
    `SELECT id, product_id, status, result_image_url, error, created_at
     FROM tryon_jobs WHERE id = $1 AND user_id = $2`,
    [jobId, userId],
  );
  if (result.rowCount === 0) throw new NotFoundError('Try-on job');
  return toView(result.rows[0]);
}

/** List the caller's jobs, newest first. */
export async function listTryonJobs(userId: string): Promise<TryonJobView[]> {
  const result = await pool.query(
    `SELECT id, product_id, status, result_image_url, error, created_at
     FROM tryon_jobs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`,
    [userId],
  );
  return result.rows.map(toView);
}

/** Normalise a DB row into the API view. */
function toView(row: Record<string, unknown>): TryonJobView {
  return {
    id: row.id as string,
    product_id: row.product_id as string,
    status: row.status as TryonJobView['status'],
    result_image_url: (row.result_image_url as string | null) ?? null,
    error: (row.error as string | null) ?? null,
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}
