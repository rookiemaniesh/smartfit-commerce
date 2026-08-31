// Outbox publisher: the second half of the outbox pattern. A polling loop
// claims committed-but-unpublished event rows (FOR UPDATE SKIP LOCKED so
// multiple worker replicas can't double-claim) and fans each event out to
// the queues that care, then marks it published.
//
// Delivery semantics are AT-LEAST-ONCE by construction: if the process
// dies between "pushed to BullMQ" and "marked published", the row is
// re-published on restart. Two things make that safe: deterministic BullMQ
// jobIds (outbox-<row id>-<queue>) let BullMQ drop exact duplicates while
// the original job is still known, and every consumer is idempotent (the
// applied_side_effects ledger, notification jobIds) for the window beyond.
// Exactly-once delivery is a myth; exactly-once *processing* via idempotent
// consumers is the achievable contract.
import { pool } from '../../lib/db.js';
import { logger } from '../../lib/logger.js';
import { enqueueNotification, enqueueSideEffect } from '../../lib/queues.js';
import type { OutboxEventType } from './writer.js';

const POLL_INTERVAL_MS = 1_000;
const BATCH_SIZE = 20;
const MAX_PUBLISH_ATTEMPTS = 10;

interface OutboxRow {
  id: string;
  event_type: OutboxEventType;
  aggregate_id: string;
  payload: Record<string, unknown>;
  correlation_id: string;
  attempts: number;
}

/** Map an outbox event to notification-template fan-out. */
const NOTIFICATION_TEMPLATE: Record<OutboxEventType, string | null> = {
  'order.paid': 'order_confirmed',
  'order.payment_failed': 'payment_failed',
  'order.cancelled': 'order_cancelled',
  'order.refunded': 'order_refunded',
};

/** Map an outbox event to a stock side effect, if any. */
const SIDE_EFFECT: Record<OutboxEventType, string | null> = {
  // Paid: the reservation becomes a real decrement.
  'order.paid': 'commit_reservation',
  // Failed payments keep their reservation — the customer may retry; only
  // cancellation frees the stock. (At scale a TTL sweeper would expire
  // stale pending orders; documented in the README.)
  'order.payment_failed': null,
  'order.cancelled': 'release_reservation',
  // Refunds don't automatically restock: returned goods re-enter stock via
  // an explicit admin decision, not a queue side effect.
  'order.refunded': null,
};

/** Publish one claimed row to its destination queues. */
async function publishRow(row: OutboxRow): Promise<void> {
  const sideEffect = SIDE_EFFECT[row.event_type];
  if (sideEffect) {
    await enqueueSideEffect(
      { effect: sideEffect, order_id: row.aggregate_id, correlation_id: row.correlation_id },
      `outbox-${row.id}-side-effect`,
    );
  }
  const template = NOTIFICATION_TEMPLATE[row.event_type];
  if (template) {
    await enqueueNotification(
      {
        template,
        user_id: row.payload.user_id as string,
        correlation_id: row.correlation_id,
        data: { ...row.payload },
      },
      `outbox-${row.id}-notification`,
    );
  }
}

/**
 * One polling pass: claim a batch, publish, mark. Returns rows handled.
 * Rows that fail to publish get exponential next_attempt_at backoff; after
 * MAX_PUBLISH_ATTEMPTS they're marked published with a loud error log so a
 * poisoned row can't wedge the whole outbox behind it forever.
 */
export async function publishPendingOnce(): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claimed = await client.query(
      `SELECT id, event_type, aggregate_id, payload, correlation_id, attempts
       FROM outbox_events
       WHERE published_at IS NULL AND next_attempt_at <= now()
       ORDER BY id
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [BATCH_SIZE],
    );
    for (const row of claimed.rows as OutboxRow[]) {
      try {
        await publishRow(row);
        await client.query(`UPDATE outbox_events SET published_at = now() WHERE id = $1`, [
          row.id,
        ]);
      } catch (err) {
        const attempts = row.attempts + 1;
        if (attempts >= MAX_PUBLISH_ATTEMPTS) {
          logger.error(
            { outboxId: row.id, eventType: row.event_type, err: (err as Error).message },
            'outbox row exhausted publish attempts — marking published to unblock; NEEDS MANUAL REPLAY',
          );
          await client.query(
            `UPDATE outbox_events SET published_at = now(), attempts = $2 WHERE id = $1`,
            [row.id, attempts],
          );
        } else {
          logger.warn(
            { outboxId: row.id, attempts, err: (err as Error).message },
            'outbox publish failed; backing off',
          );
          await client.query(
            `UPDATE outbox_events
             SET attempts = $2, next_attempt_at = now() + ($3 || ' seconds')::interval
             WHERE id = $1`,
            [row.id, attempts, Math.min(2 ** attempts, 300)],
          );
        }
      }
    }
    await client.query('COMMIT');
    return claimed.rowCount ?? 0;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Run the publisher loop until the returned stop function is called. */
export function startPublisher(): () => Promise<void> {
  let running = true;
  let current: Promise<void> = Promise.resolve();
  const loop = async (): Promise<void> => {
    while (running) {
      try {
        const handled = await publishPendingOnce();
        // Busy: immediately look for more. Idle: sleep one interval.
        if (handled === 0) {
          await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        }
      } catch (err) {
        logger.error({ err: (err as Error).message }, 'outbox publisher pass failed');
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      }
    }
  };
  current = loop();
  return async () => {
    running = false;
    await current;
  };
}
