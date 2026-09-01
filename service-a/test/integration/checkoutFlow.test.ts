// The full money path, end to end against real Postgres + Redis
// (INTEGRATION=1): cart -> idempotent order -> payment webhook -> outbox
// publish -> side-effect consumer (stock settlement, idempotent) ->
// notification job on the queue. This is the test that proves the pieces
// compose — each layer is also unit/integration tested on its own.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { pool } from '../../src/lib/db.js';
import { createOrder } from '../../src/domain/orders/service.js';
import { processWebhookEvent } from '../../src/domain/payments/webhookProcessor.js';
import { publishPendingOnce } from '../../src/domain/outbox/publisher.js';
import { applySideEffect } from '../../src/worker/sideEffects.js';
import { notificationsQueue, sideEffectsQueue, closeQueues } from '../../src/lib/queues.js';

const run = process.env.INTEGRATION === '1' ? describe : describe.skip;

let userId: string;
let variantId: string;

run('checkout -> payment -> notification flow', () => {
  beforeAll(async () => {
    const user = await pool.query(
      `INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id`,
      [`flow-${randomUUID()}@test.local`],
    );
    userId = user.rows[0].id;
    const product = await pool.query(
      `INSERT INTO products (name, image_url) VALUES ('Flow Test Shirt', 'https://example.com/f.jpg')
       RETURNING id`,
    );
    const variant = await pool.query(
      `INSERT INTO product_variants (product_id, sku, size, color, price_paise, stock_available)
       VALUES ($1, $2, 'L', 'black', 120000, 5) RETURNING id`,
      [product.rows[0].id, `FLOW-${randomUUID().slice(0, 8)}`],
    );
    variantId = variant.rows[0].id;
    const cart = await pool.query(`INSERT INTO carts (user_id) VALUES ($1) RETURNING id`, [userId]);
    await pool.query(`INSERT INTO cart_items (cart_id, variant_id, quantity) VALUES ($1, $2, 2)`, [
      cart.rows[0].id,
      variantId,
    ]);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM idempotency_keys WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM order_items WHERE product_name = 'Flow Test Shirt'`);
    await pool.query(
      `DELETE FROM payments WHERE order_id IN (SELECT id FROM orders WHERE user_id = $1)`,
      [userId],
    );
    await pool.query(
      `DELETE FROM outbox_events WHERE aggregate_id IN (SELECT id FROM orders WHERE user_id = $1)`,
      [userId],
    );
    await pool.query(`DELETE FROM orders WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM products WHERE name = 'Flow Test Shirt'`);
    await closeQueues();
    await pool.end();
  });

  it('carries an order from checkout to settled stock and a queued notification', async () => {
    // 1. Checkout: order created from cart, stock reserved.
    const { order } = await createOrder(userId, randomUUID(), {});
    expect(order.status).toBe('pending');
    expect(order.total_paise).toBe(240000);
    const reserved = await pool.query(
      `SELECT stock_available, stock_reserved FROM product_variants WHERE id = $1`,
      [variantId],
    );
    expect(reserved.rows[0]).toEqual({ stock_available: 5, stock_reserved: 2 });

    // 2. Payment initiated out-of-band (gateway call not part of this
    // test): order carries a razorpay order id and is processing payment.
    const rpOrderId = `order_flow_${randomUUID().slice(0, 8)}`;
    await pool.query(
      `UPDATE orders SET status = 'payment_processing', razorpay_order_id = $2 WHERE id = $1`,
      [order.id, rpOrderId],
    );

    // 3. Razorpay reports capture via webhook (delivered twice — retries
    // must be harmless).
    const event = {
      event: 'payment.captured',
      payload: {
        payment: {
          entity: { id: `pay_flow_${randomUUID().slice(0, 8)}`, order_id: rpOrderId, amount: 240000 },
        },
      },
    };
    await processWebhookEvent(`evt_flow_${randomUUID().slice(0, 8)}`, event, 'corr-flow');
    await processWebhookEvent(`evt_flow_${randomUUID().slice(0, 8)}`, event, 'corr-flow');
    const paid = await pool.query(`SELECT status FROM orders WHERE id = $1`, [order.id]);
    expect(paid.rows[0].status).toBe('paid');

    // 4. Outbox publisher fans the single order.paid event out to queues.
    await publishPendingOnce();
    const outbox = await pool.query(
      `SELECT id, published_at FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'order.paid'`,
      [order.id],
    );
    expect(outbox.rowCount).toBe(1);
    expect(outbox.rows[0].published_at).not.toBeNull();

    const sideEffectJob = await sideEffectsQueue.getJob(`outbox-${outbox.rows[0].id}-side-effect`);
    expect(sideEffectJob?.data).toMatchObject({ effect: 'commit_reservation', order_id: order.id });
    const notificationJob = await notificationsQueue.getJob(
      `outbox-${outbox.rows[0].id}-notification`,
    );
    expect(notificationJob?.data).toMatchObject({
      template: 'order_confirmed',
      user_id: userId,
      correlation_id: 'corr-flow',
    });

    // 5. Side-effect consumer settles stock — and a redelivery is a no-op.
    expect(await applySideEffect(sideEffectJob!.data)).toBe('applied');
    expect(await applySideEffect(sideEffectJob!.data)).toBe('skipped');
    const settled = await pool.query(
      `SELECT stock_available, stock_reserved FROM product_variants WHERE id = $1`,
      [variantId],
    );
    expect(settled.rows[0]).toEqual({ stock_available: 3, stock_reserved: 0 });

    // Clean the queue jobs this test created.
    await sideEffectJob!.remove();
    await notificationJob!.remove();
  });
});
