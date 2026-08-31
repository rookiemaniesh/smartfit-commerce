// Razorpay webhook verification + idempotent processing.
//
// Razorpay retries any delivery that doesn't get a 2xx, so this handler
// must be safe to run any number of times per event. Three layers make it
// so:
//   1. webhook_events UNIQUE (provider, event_id): a redelivered event is
//      detected atomically at INSERT time and acknowledged without work.
//   2. payments UNIQUE (razorpay_payment_id): the same payment can never be
//      recorded twice even across *different* event ids.
//   3. applyTransition with noopIfAlready: an order already in the target
//      state is a success, and its outbox event is NOT re-emitted.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { config, requireConfigured } from '../../config.js';
import { pool, withTransaction } from '../../lib/db.js';
import { UnauthorizedError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { applyTransition, type OrderStatus } from '../orders/stateMachine.js';
import { writeOutboxEvent } from '../outbox/writer.js';

/**
 * Verify the X-Razorpay-Signature HMAC over the RAW request body.
 * Verification is mandatory: an unsigned request could otherwise mark
 * arbitrary orders paid. timingSafeEqual prevents byte-by-byte timing
 * probes of the expected signature.
 */
export function verifySignature(rawBody: Buffer, signature: string | undefined): void {
  requireConfigured('Payment webhooks', ['RAZORPAY_WEBHOOK_SECRET']);
  if (!signature) throw new UnauthorizedError('Missing webhook signature');
  const expected = createHmac('sha256', config.RAZORPAY_WEBHOOK_SECRET as string)
    .update(rawBody)
    .digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new UnauthorizedError('Invalid webhook signature');
  }
}

interface PaymentEntity {
  id: string;
  order_id: string;
  amount: number;
  method?: string;
  error_code?: string | null;
  error_description?: string | null;
}

interface RefundEntity {
  id: string;
  payment_id: string;
}

interface WebhookPayload {
  event: string;
  payload?: {
    payment?: { entity: PaymentEntity };
    refund?: { entity: RefundEntity };
  };
}

/** Resolve a Razorpay order id to our local order id. */
async function findLocalOrder(razorpayOrderId: string): Promise<{ id: string } | null> {
  const result = await pool.query(`SELECT id FROM orders WHERE razorpay_order_id = $1`, [
    razorpayOrderId,
  ]);
  return (result.rows[0] as { id: string } | undefined) ?? null;
}

/**
 * Walk an order to `paid` along legal state-machine edges. Normally one hop
 * from payment_processing, but a capture can legitimately arrive while the
 * order is payment_failed (customer retried inside the same Razorpay
 * checkout) or pending (out-of-order delivery). Walking the machine's own
 * edges keeps the audit trail honest instead of adding a webhook-only
 * shortcut edge. Returns null when the order is in a state where a capture
 * is an ops problem (cancelled/refunded), which is logged, not thrown —
 * retrying the delivery would never fix it.
 */
async function walkToPaid(
  client: Parameters<typeof applyTransition>[0],
  orderId: string,
  reason: string,
): Promise<{ userId: string; totalPaise: number; noop: boolean } | null> {
  const PATH_FROM: Partial<Record<OrderStatus, OrderStatus[]>> = {
    paid: [],
    payment_processing: ['paid'],
    pending: ['payment_processing', 'paid'],
    payment_failed: ['pending', 'payment_processing', 'paid'],
  };
  const status = await client.query(`SELECT status FROM orders WHERE id = $1 FOR UPDATE`, [
    orderId,
  ]);
  const current = status.rows[0].status as OrderStatus;
  const hops = PATH_FROM[current];
  if (hops === undefined) {
    logger.error({ orderId, current }, 'payment captured for order in terminal state');
    return null;
  }
  let last: Awaited<ReturnType<typeof applyTransition>> | null = null;
  for (const hop of hops) {
    last = await applyTransition(client, orderId, hop, { reason });
  }
  if (last === null) {
    // Already paid: fetch identity fields for the caller, flag the noop.
    const row = await client.query(`SELECT user_id, total_paise FROM orders WHERE id = $1`, [
      orderId,
    ]);
    return { userId: row.rows[0].user_id, totalPaise: row.rows[0].total_paise, noop: true };
  }
  return { userId: last.userId, totalPaise: last.totalPaise, noop: false };
}

/**
 * Process one verified webhook event, exactly once. Returns 'duplicate'
 * when the event id was seen before. Throwing makes the HTTP handler
 * return 5xx so Razorpay redelivers later — the right behaviour for
 * transient failures (DB down), and harmless for permanent ones thanks to
 * the dedup layers.
 */
export async function processWebhookEvent(
  eventId: string,
  rawPayload: WebhookPayload,
  correlationId: string,
): Promise<'processed' | 'duplicate' | 'ignored'> {
  const inserted = await pool.query(
    `INSERT INTO webhook_events (provider, event_id, event_type, payload)
     VALUES ('razorpay', $1, $2, $3)
     ON CONFLICT (provider, event_id) DO NOTHING
     RETURNING id`,
    [eventId, rawPayload.event, rawPayload],
  );
  if (inserted.rowCount === 0) {
    logger.info({ eventId }, 'duplicate webhook delivery acknowledged');
    return 'duplicate';
  }
  const ledgerId = inserted.rows[0].id as number;

  let outcome: 'processed' | 'ignored' = 'processed';
  switch (rawPayload.event) {
    case 'payment.captured':
      await handleCaptured(rawPayload.payload!.payment!.entity, correlationId);
      break;
    case 'payment.failed':
      await handleFailed(rawPayload.payload!.payment!.entity, correlationId);
      break;
    case 'refund.processed':
      await handleRefunded(rawPayload.payload!.refund!.entity, correlationId);
      break;
    default:
      // Unknown event types are recorded and acknowledged — returning 5xx
      // would just make Razorpay retry something we'll never handle.
      logger.info({ event: rawPayload.event }, 'ignoring unhandled webhook event type');
      outcome = 'ignored';
  }
  await pool.query(`UPDATE webhook_events SET processed_at = now() WHERE id = $1`, [ledgerId]);
  return outcome;
}

/** payment.captured: record the payment, move to paid, emit order.paid. */
async function handleCaptured(payment: PaymentEntity, correlationId: string): Promise<void> {
  const order = await findLocalOrder(payment.order_id);
  if (!order) {
    // A capture we can't attribute is an ops emergency (money taken, no
    // order) — log at error and acknowledge; retrying won't create the order.
    logger.error({ razorpayOrderId: payment.order_id }, 'captured payment for unknown order');
    return;
  }
  await withTransaction(async (client) => {
    const recorded = await client.query(
      `INSERT INTO payments (order_id, razorpay_payment_id, status, amount_paise, method)
       VALUES ($1, $2, 'captured', $3, $4)
       ON CONFLICT (razorpay_payment_id) DO NOTHING`,
      [order.id, payment.id, payment.amount, payment.method ?? null],
    );
    const result = await walkToPaid(client, order.id, `payment ${payment.id} captured`);
    if (result === null) return;
    // Only the delivery that actually performed the transition emits the
    // event — a noop re-run must not trigger a second confirmation email
    // or a second inventory decrement.
    if (!result.noop && recorded.rowCount === 1) {
      await writeOutboxEvent(client, {
        type: 'order.paid',
        aggregateType: 'order',
        aggregateId: order.id,
        payload: {
          order_id: order.id,
          user_id: result.userId,
          total_paise: result.totalPaise,
          razorpay_payment_id: payment.id,
        },
        correlationId,
      });
    }
  });
}

/** payment.failed: record the failure, move to payment_failed, emit event. */
async function handleFailed(payment: PaymentEntity, correlationId: string): Promise<void> {
  const order = await findLocalOrder(payment.order_id);
  if (!order) {
    logger.warn({ razorpayOrderId: payment.order_id }, 'failed payment for unknown order');
    return;
  }
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO payments (order_id, razorpay_payment_id, status, amount_paise, method, error_code, error_description)
       VALUES ($1, $2, 'failed', $3, $4, $5, $6)
       ON CONFLICT (razorpay_payment_id) DO NOTHING`,
      [order.id, payment.id, payment.amount, payment.method ?? null,
       payment.error_code ?? null, payment.error_description ?? null],
    );
    // A failure arriving after a successful capture (out-of-order delivery)
    // must not clobber the paid state: noopIfAlready only covers the target
    // state, so check explicitly.
    const status = await client.query(`SELECT status FROM orders WHERE id = $1 FOR UPDATE`, [
      order.id,
    ]);
    const current = status.rows[0].status as OrderStatus;
    if (current !== 'payment_processing') {
      logger.info({ orderId: order.id, current }, 'payment.failed ignored in current state');
      return;
    }
    const result = await applyTransition(client, order.id, 'payment_failed', {
      reason: `payment ${payment.id} failed: ${payment.error_description ?? 'unknown'}`,
    });
    await writeOutboxEvent(client, {
      type: 'order.payment_failed',
      aggregateType: 'order',
      aggregateId: order.id,
      payload: { order_id: order.id, user_id: result.userId, error: payment.error_description },
      correlationId,
    });
  });
}

/** refund.processed: mark payment refunded, move order to refunded. */
async function handleRefunded(refund: RefundEntity, correlationId: string): Promise<void> {
  const payment = await pool.query(
    `SELECT order_id FROM payments WHERE razorpay_payment_id = $1`,
    [refund.payment_id],
  );
  if (payment.rowCount === 0) {
    logger.error({ refundId: refund.id }, 'refund for unknown payment');
    return;
  }
  const orderId = payment.rows[0].order_id as string;
  await withTransaction(async (client) => {
    await client.query(
      `UPDATE payments SET status = 'refunded' WHERE razorpay_payment_id = $1`,
      [refund.payment_id],
    );
    const result = await applyTransition(client, orderId, 'refunded', {
      reason: `refund ${refund.id} processed`,
      noopIfAlready: true,
    });
    if (!result.noop) {
      await writeOutboxEvent(client, {
        type: 'order.refunded',
        aggregateType: 'order',
        aggregateId: orderId,
        payload: { order_id: orderId, user_id: result.userId, total_paise: result.totalPaise },
        correlationId,
      });
    }
  });
}
