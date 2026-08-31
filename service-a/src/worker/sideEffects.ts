// Consumer for the order-side-effects queue: stock reservation settlement.
// Runs in the worker process, not the API — checkout returns fast and this
// applies the slow/consistency-sensitive follow-up work.
//
// Idempotency: queue delivery is at-least-once, and stock math applied
// twice is corruption. Each (order, effect) is recorded in
// applied_side_effects in the SAME transaction as the stock update, so a
// redelivered job short-circuits.
import { Worker, type Job } from 'bullmq';
import { withTransaction } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { createRedis } from '../lib/redis.js';
import { assertValid } from '../lib/schemas.js';
import { QUEUE_NAMES } from '../lib/queues.js';
import { invalidateCache } from '../domain/catalog/service.js';

interface SideEffectPayload {
  effect: 'commit_reservation' | 'release_reservation';
  order_id: string;
  correlation_id: string;
}

/** Apply one side effect exactly once. */
export async function applySideEffect(payload: SideEffectPayload): Promise<'applied' | 'skipped'> {
  const outcome = await withTransaction(async (client) => {
    const claimed = await client.query(
      `INSERT INTO applied_side_effects (order_id, effect_type) VALUES ($1, $2)
       ON CONFLICT DO NOTHING RETURNING order_id`,
      [payload.order_id, payload.effect],
    );
    if (claimed.rowCount === 0) return 'skipped' as const;

    const items = await client.query(
      `SELECT variant_id, quantity FROM order_items WHERE order_id = $1`,
      [payload.order_id],
    );
    for (const item of items.rows) {
      if (payload.effect === 'commit_reservation') {
        await client.query(
          `UPDATE product_variants
           SET stock_reserved = stock_reserved - $2, stock_available = stock_available - $2
           WHERE id = $1`,
          [item.variant_id, item.quantity],
        );
      } else {
        await client.query(
          `UPDATE product_variants SET stock_reserved = stock_reserved - $2 WHERE id = $1`,
          [item.variant_id, item.quantity],
        );
      }
    }
    return 'applied' as const;
  });
  if (outcome === 'applied') await invalidateCache();
  return outcome;
}

/** Start the side-effects worker. */
export function startSideEffectsWorker(): Worker {
  const worker = new Worker(
    QUEUE_NAMES.sideEffects,
    async (job: Job) => {
      assertValid('order-side-effect', job.data);
      const payload = job.data as SideEffectPayload;
      const log = logger.child({ correlationId: payload.correlation_id, jobId: job.id });
      const outcome = await applySideEffect(payload);
      log.info({ effect: payload.effect, orderId: payload.order_id, outcome }, 'side effect handled');
    },
    { connection: createRedis(), concurrency: 5 },
  );
  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err: err.message }, 'side-effect job failed');
  });
  return worker;
}
