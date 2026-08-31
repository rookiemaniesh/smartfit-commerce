// Integration tests for idempotent order creation, run against a real
// Postgres (INTEGRATION=1 + DATABASE_URL). These prove the money-adjacent
// guarantees: a retried request cannot create a second order or reserve
// stock twice, key reuse with a different body is rejected, and concurrent
// duplicates are safe.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { pool } from '../../src/lib/db.js';
import { createOrder } from '../../src/domain/orders/service.js';

const run = process.env.INTEGRATION === '1' ? describe : describe.skip;

let userId: string;
let variantId: string;

/** Put `qty` of the test variant in the test user's cart. */
async function fillCart(qty: number): Promise<void> {
  const cart = await pool.query(
    `INSERT INTO carts (user_id) VALUES ($1)
     ON CONFLICT (user_id) DO UPDATE SET updated_at = now() RETURNING id`,
    [userId],
  );
  await pool.query(
    `INSERT INTO cart_items (cart_id, variant_id, quantity) VALUES ($1, $2, $3)
     ON CONFLICT (cart_id, variant_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
    [cart.rows[0].id, variantId, qty],
  );
}

run('idempotent order creation', () => {
  beforeAll(async () => {
    const user = await pool.query(
      `INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id`,
      [`idem-${randomUUID()}@test.local`],
    );
    userId = user.rows[0].id;
    const product = await pool.query(
      `INSERT INTO products (name, image_url) VALUES ('Idem Test Shirt', 'https://example.com/x.jpg')
       RETURNING id`,
    );
    const variant = await pool.query(
      `INSERT INTO product_variants (product_id, sku, size, color, price_paise, stock_available)
       VALUES ($1, $2, 'M', 'blue', 50000, 10) RETURNING id`,
      [product.rows[0].id, `IDEM-${randomUUID().slice(0, 8)}`],
    );
    variantId = variant.rows[0].id;
  });

  afterAll(async () => {
    // FK order matters: idempotency keys and orders reference the user
    // without cascade; order_items cascade away with their orders.
    await pool.query(`DELETE FROM idempotency_keys WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM order_items WHERE product_name = 'Idem Test Shirt'`);
    await pool.query(`DELETE FROM orders WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM products WHERE name = 'Idem Test Shirt'`);
    await pool.end();
  });

  it('a retried request returns the original order and reserves stock once', async () => {
    await fillCart(2);
    const key = randomUUID();
    const first = await createOrder(userId, key, {});
    expect(first.replayed).toBe(false);
    expect(first.order.status).toBe('pending');

    // Retry after success: cart is now empty, but the stored response must
    // be replayed — NOT a CART_EMPTY error and NOT a second order.
    const second = await createOrder(userId, key, {});
    expect(second.replayed).toBe(true);
    expect(second.order.id).toBe(first.order.id);

    const reserved = await pool.query(
      `SELECT stock_reserved FROM product_variants WHERE id = $1`,
      [variantId],
    );
    expect(reserved.rows[0].stock_reserved).toBe(2);

    const count = await pool.query(`SELECT count(*)::int AS n FROM orders WHERE user_id = $1`, [
      userId,
    ]);
    expect(count.rows[0].n).toBe(1);
  });

  it('rejects the same key with a different request body', async () => {
    await fillCart(1);
    const key = randomUUID();
    await createOrder(userId, key, {});
    await expect(createOrder(userId, key, { different: true })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
      status: 422,
    });
  });

  it('two concurrent requests with one key produce exactly one order', async () => {
    await fillCart(1);
    const key = randomUUID();
    const before = await pool.query(`SELECT count(*)::int AS n FROM orders WHERE user_id = $1`, [
      userId,
    ]);
    const results = await Promise.allSettled([
      createOrder(userId, key, {}),
      createOrder(userId, key, {}),
    ]);
    // One request wins; the other either replays the winner's result or —
    // if it arrived while the winner was mid-flight — gets REQUEST_IN_FLIGHT.
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    for (const r of results) {
      if (r.status === 'rejected') {
        expect((r.reason as { code: string }).code).toBe('REQUEST_IN_FLIGHT');
      }
    }
    const after = await pool.query(`SELECT count(*)::int AS n FROM orders WHERE user_id = $1`, [
      userId,
    ]);
    expect(after.rows[0].n - before.rows[0].n).toBe(1);
  });

  it('replays a definitive business failure instead of re-executing', async () => {
    // Empty cart -> CART_EMPTY is stored and replayed for the same key.
    const key = randomUUID();
    await expect(createOrder(userId, key, {})).rejects.toMatchObject({ code: 'CART_EMPTY' });
    await expect(createOrder(userId, key, {})).rejects.toMatchObject({ code: 'CART_EMPTY' });
  });

  it('refuses to oversell under the row lock', async () => {
    await fillCart(9); // 10 available, 4 already reserved by earlier tests
    await expect(createOrder(userId, randomUUID(), {})).rejects.toMatchObject({
      code: 'INSUFFICIENT_STOCK',
    });
  });
});
