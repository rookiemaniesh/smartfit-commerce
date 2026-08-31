// Integration tests for idempotent webhook processing (INTEGRATION=1 +
// real Postgres). These prove the layers that make Razorpay's
// retry-on-non-2xx behaviour safe: event-id dedup, payment-id dedup across
// distinct events, out-of-order failure suppression, and the legal-edge
// walk for late captures.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { pool } from '../../src/lib/db.js';
import { processWebhookEvent } from '../../src/domain/payments/webhookProcessor.js';

const run = process.env.INTEGRATION === '1' ? describe : describe.skip;

let userId: string;

/** Create a fresh order in the given status with a razorpay order id. */
async function makeOrder(status: string): Promise<{ id: string; rpOrderId: string }> {
  const rpOrderId = `order_${randomUUID().slice(0, 12)}`;
  const result = await pool.query(
    `INSERT INTO orders (user_id, status, total_paise, razorpay_order_id)
     VALUES ($1, $2, 50000, $3) RETURNING id`,
    [userId, status, rpOrderId],
  );
  return { id: result.rows[0].id, rpOrderId };
}

/** Build a payment.captured webhook payload for an order. */
function captured(rpOrderId: string, paymentId: string) {
  return {
    event: 'payment.captured',
    payload: { payment: { entity: { id: paymentId, order_id: rpOrderId, amount: 50000 } } },
  };
}

run('idempotent webhook processing', () => {
  beforeAll(async () => {
    const user = await pool.query(
      `INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id`,
      [`wh-${randomUUID()}@test.local`],
    );
    userId = user.rows[0].id;
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM payments WHERE order_id IN (SELECT id FROM orders WHERE user_id = $1)`, [userId]);
    await pool.query(`DELETE FROM outbox_events WHERE aggregate_id IN (SELECT id FROM orders WHERE user_id = $1)`, [userId]);
    await pool.query(`DELETE FROM orders WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM webhook_events WHERE event_id LIKE 'evt_test_%'`);
    await pool.end();
  });

  it('a redelivered event id is acknowledged without reprocessing', async () => {
    const order = await makeOrder('payment_processing');
    const evt = `evt_test_${randomUUID().slice(0, 8)}`;
    const payload = captured(order.rpOrderId, `pay_${randomUUID().slice(0, 8)}`);
    expect(await processWebhookEvent(evt, payload, 'corr')).toBe('processed');
    expect(await processWebhookEvent(evt, payload, 'corr')).toBe('duplicate');
    const events = await pool.query(
      `SELECT count(*)::int AS n FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'order.paid'`,
      [order.id],
    );
    expect(events.rows[0].n).toBe(1);
  });

  it('the same payment in two distinct events is applied once', async () => {
    const order = await makeOrder('payment_processing');
    const paymentId = `pay_${randomUUID().slice(0, 8)}`;
    await processWebhookEvent(`evt_test_${randomUUID().slice(0, 8)}`, captured(order.rpOrderId, paymentId), 'c');
    await processWebhookEvent(`evt_test_${randomUUID().slice(0, 8)}`, captured(order.rpOrderId, paymentId), 'c');
    const payments = await pool.query(`SELECT count(*)::int AS n FROM payments WHERE razorpay_payment_id = $1`, [paymentId]);
    expect(payments.rows[0].n).toBe(1);
    const events = await pool.query(
      `SELECT count(*)::int AS n FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'order.paid'`,
      [order.id],
    );
    expect(events.rows[0].n).toBe(1);
    const status = await pool.query(`SELECT status FROM orders WHERE id = $1`, [order.id]);
    expect(status.rows[0].status).toBe('paid');
  });

  it('payment.failed after a capture does not clobber the paid state', async () => {
    const order = await makeOrder('payment_processing');
    await processWebhookEvent(
      `evt_test_${randomUUID().slice(0, 8)}`,
      captured(order.rpOrderId, `pay_${randomUUID().slice(0, 8)}`),
      'c',
    );
    await processWebhookEvent(
      `evt_test_${randomUUID().slice(0, 8)}`,
      {
        event: 'payment.failed',
        payload: {
          payment: {
            entity: {
              id: `pay_${randomUUID().slice(0, 8)}`,
              order_id: order.rpOrderId,
              amount: 50000,
              error_description: 'card declined',
            },
          },
        },
      },
      'c',
    );
    const status = await pool.query(`SELECT status FROM orders WHERE id = $1`, [order.id]);
    expect(status.rows[0].status).toBe('paid');
  });

  it('a capture on a payment_failed order walks legal edges to paid', async () => {
    const order = await makeOrder('payment_failed');
    await processWebhookEvent(
      `evt_test_${randomUUID().slice(0, 8)}`,
      captured(order.rpOrderId, `pay_${randomUUID().slice(0, 8)}`),
      'c',
    );
    const status = await pool.query(`SELECT status FROM orders WHERE id = $1`, [order.id]);
    expect(status.rows[0].status).toBe('paid');
    // The walk is auditable: history shows each hop, no shortcuts.
    const history = await pool.query(
      `SELECT from_status, to_status FROM order_status_history WHERE order_id = $1 ORDER BY id`,
      [order.id],
    );
    expect(history.rows).toEqual([
      { from_status: 'payment_failed', to_status: 'pending' },
      { from_status: 'pending', to_status: 'payment_processing' },
      { from_status: 'payment_processing', to_status: 'paid' },
    ]);
  });

  it('refund.processed moves a paid order to refunded exactly once', async () => {
    const order = await makeOrder('payment_processing');
    const paymentId = `pay_${randomUUID().slice(0, 8)}`;
    await processWebhookEvent(`evt_test_${randomUUID().slice(0, 8)}`, captured(order.rpOrderId, paymentId), 'c');
    const refundEvent = {
      event: 'refund.processed',
      payload: { refund: { entity: { id: `rfnd_${randomUUID().slice(0, 8)}`, payment_id: paymentId } } },
    };
    await processWebhookEvent(`evt_test_${randomUUID().slice(0, 8)}`, refundEvent, 'c');
    await processWebhookEvent(`evt_test_${randomUUID().slice(0, 8)}`, refundEvent, 'c');
    const status = await pool.query(`SELECT status FROM orders WHERE id = $1`, [order.id]);
    expect(status.rows[0].status).toBe('refunded');
    const events = await pool.query(
      `SELECT count(*)::int AS n FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'order.refunded'`,
      [order.id],
    );
    expect(events.rows[0].n).toBe(1);
  });
});
