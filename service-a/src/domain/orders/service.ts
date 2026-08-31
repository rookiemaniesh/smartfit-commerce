// Order use-cases: idempotent creation from the cart, reads, cancellation.
import { createHash } from 'node:crypto';
import { pool, withTransaction } from '../../lib/db.js';
import {
  ApiError,
  ConflictError,
  NotFoundError,
  UnprocessableError,
} from '../../lib/errors.js';
import { applyTransition, type OrderStatus } from './stateMachine.js';
import { writeOutboxEvent } from '../outbox/writer.js';
import { invalidateCache } from '../catalog/service.js';

export interface OrderView {
  id: string;
  status: OrderStatus;
  total_paise: number;
  currency: string;
  created_at: string;
  items: {
    variant_id: string;
    product_name: string;
    variant_label: string;
    quantity: number;
    unit_price_paise: number;
  }[];
}

/** Stable hash of the request body, used to detect idempotency-key reuse. */
function hashRequest(body: unknown): string {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

/** Load a full order view; scoped to a user unless userId is null (admin). */
export async function getOrder(orderId: string, userId: string | null): Promise<OrderView> {
  const order = await pool.query(
    `SELECT id, status, total_paise, currency, created_at, user_id FROM orders WHERE id = $1`,
    [orderId],
  );
  // A user asking about someone else's order gets the same 404 as a missing
  // one: existence of other people's orders is not their business.
  if (order.rowCount === 0 || (userId !== null && order.rows[0].user_id !== userId)) {
    throw new NotFoundError('Order');
  }
  const items = await pool.query(
    `SELECT variant_id, product_name, variant_label, quantity, unit_price_paise
     FROM order_items WHERE order_id = $1 ORDER BY product_name`,
    [orderId],
  );
  const row = order.rows[0];
  return {
    id: row.id,
    status: row.status,
    total_paise: row.total_paise,
    currency: (row.currency as string).trim(),
    created_at: row.created_at,
    items: items.rows,
  };
}

/** List the caller's orders, newest first. */
export async function listOrders(userId: string): Promise<Omit<OrderView, 'items'>[]> {
  const result = await pool.query(
    `SELECT id, status, total_paise, currency, created_at FROM orders
     WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
    [userId],
  );
  return result.rows.map((r) => ({ ...r, currency: (r.currency as string).trim() }));
}

/**
 * Create an order from the user's cart, idempotently.
 *
 * The idempotency key is CLIENT-generated (a UUID minted when the checkout
 * button is rendered/pressed) because only the client knows whether a
 * request is a genuine retry: if the first attempt times out after the
 * server processed it, the client holds the only piece of state — "I
 * already sent this" — that links the retry to the original. A
 * server-generated key would only exist in a response the client never
 * received, so it can't deduplicate anything.
 *
 * Flow: claim the key row first (INSERT .. ON CONFLICT DO NOTHING), then do
 * the real work, then store the response on the key row. A duplicate
 * request either replays the stored response or — if the original is still
 * in flight — gets a 409 telling it to retry shortly. The key must be
 * claimed BEFORE reading the cart because success clears the cart: a retry
 * after success would otherwise see an empty cart and fail confusingly.
 */
export async function createOrder(
  userId: string,
  idempotencyKey: string,
  requestBody: unknown,
): Promise<{ order: OrderView; replayed: boolean }> {
  const requestHash = hashRequest(requestBody);
  const claimed = await pool.query(
    `INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, key) DO NOTHING
     RETURNING user_id`,
    [userId, idempotencyKey, requestHash],
  );

  if (claimed.rowCount === 0) {
    // Key already exists: replay, reject reuse, or report in-flight.
    const existing = await pool.query(
      `SELECT request_hash, response_status, response_body FROM idempotency_keys
       WHERE user_id = $1 AND key = $2`,
      [userId, idempotencyKey],
    );
    const row = existing.rows[0]!;
    if (row.request_hash !== requestHash) {
      throw new UnprocessableError(
        'IDEMPOTENCY_KEY_REUSED',
        'This idempotency key was already used with a different request body',
      );
    }
    if (row.response_status === null) {
      throw new ConflictError(
        'REQUEST_IN_FLIGHT',
        'The original request with this idempotency key is still being processed; retry shortly',
      );
    }
    if (row.response_status >= 400) {
      // The original attempt failed definitively; replay its error.
      const body = row.response_body as { error: { code: string; message: string } };
      throw new ApiError(row.response_status, body.error.code, body.error.message);
    }
    return { order: (row.response_body as { order: OrderView }).order, replayed: true };
  }

  try {
    const order = await withTransaction(async (client) => {
      // Snapshot the cart with variant rows LOCKED (FOR UPDATE, ordered by
      // id so two concurrent checkouts lock in the same order and cannot
      // deadlock). The lock makes the sellable-stock check authoritative:
      // no other checkout can reserve the same units concurrently.
      const cart = await client.query(
        `SELECT ci.variant_id, ci.quantity, v.price_paise, v.currency, v.size, v.color,
                v.stock_available, v.stock_reserved, p.name AS product_name
         FROM carts c
         JOIN cart_items ci ON ci.cart_id = c.id
         JOIN product_variants v ON v.id = ci.variant_id
         JOIN products p ON p.id = v.product_id
         WHERE c.user_id = $1
         ORDER BY v.id
         FOR UPDATE OF v`,
        [userId],
      );
      if (cart.rowCount === 0) {
        throw new UnprocessableError('CART_EMPTY', 'Your cart is empty');
      }
      for (const row of cart.rows) {
        const sellable = (row.stock_available as number) - (row.stock_reserved as number);
        if (sellable < (row.quantity as number)) {
          throw new UnprocessableError(
            'INSUFFICIENT_STOCK',
            `Only ${sellable} left of ${row.product_name} (${row.size}/${row.color})`,
          );
        }
      }

      const total = cart.rows.reduce(
        (sum, r) => sum + (r.price_paise as number) * (r.quantity as number),
        0,
      );
      const inserted = await client.query(
        `INSERT INTO orders (user_id, status, total_paise, currency) VALUES ($1, 'pending', $2, $3)
         RETURNING id, status, total_paise, currency, created_at`,
        [userId, total, cart.rows[0].currency],
      );
      const orderId = inserted.rows[0].id as string;

      for (const row of cart.rows) {
        await client.query(
          `INSERT INTO order_items (order_id, variant_id, quantity, unit_price_paise, product_name, variant_label)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [orderId, row.variant_id, row.quantity, row.price_paise, row.product_name,
           `${row.size}/${row.color}`],
        );
        // Reserve stock NOW, inside this transaction — not after payment.
        // Reserving at creation is what prevents overselling in the window
        // between checkout and payment settlement; the reservation is
        // committed or released later by queue-driven side effects.
        await client.query(
          `UPDATE product_variants SET stock_reserved = stock_reserved + $2 WHERE id = $1`,
          [row.variant_id, row.quantity],
        );
      }
      await client.query(
        `INSERT INTO order_status_history (order_id, from_status, to_status, reason)
         VALUES ($1, NULL, 'pending', 'order created')`,
        [orderId],
      );
      // Ordering a cart consumes it.
      await client.query(
        `DELETE FROM cart_items ci USING carts c WHERE ci.cart_id = c.id AND c.user_id = $1`,
        [userId],
      );
      // Link the key to the order inside the same transaction.
      await client.query(
        `UPDATE idempotency_keys SET order_id = $3 WHERE user_id = $1 AND key = $2`,
        [userId, idempotencyKey, orderId],
      );

      const view = await buildOrderView(client, inserted.rows[0]);
      return view;
    });
    // Reservations changed sellable counts; drop the catalog cache so
    // shoppers don't see stock that is no longer available.
    await invalidateCache();

    // Persist the successful response for future replays. Outside the
    // transaction is fine: if we crash between COMMIT and this UPDATE the
    // key row has order_id set, and the recovery below rebuilds the view.
    await pool.query(
      `UPDATE idempotency_keys SET response_status = 201, response_body = $3
       WHERE user_id = $1 AND key = $2`,
      [userId, idempotencyKey, { order }],
    );
    return { order, replayed: false };
  } catch (err) {
    // Persist definitive business failures so retries replay them instead
    // of re-executing; transient/unknown errors free the key for retry.
    if (err instanceof ApiError && err.status < 500) {
      await pool.query(
        `UPDATE idempotency_keys SET response_status = $3, response_body = $4
         WHERE user_id = $1 AND key = $2`,
        [userId, idempotencyKey, err.status,
         { error: { code: err.code, message: err.message } }],
      );
    } else {
      await pool.query(`DELETE FROM idempotency_keys WHERE user_id = $1 AND key = $2`, [
        userId, idempotencyKey,
      ]);
    }
    throw err;
  }
}

/** Assemble an OrderView from an orders row + its items, on any client. */
async function buildOrderView(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> },
  orderRow: Record<string, unknown>,
): Promise<OrderView> {
  const items = await client.query(
    `SELECT variant_id, product_name, variant_label, quantity, unit_price_paise
     FROM order_items WHERE order_id = $1 ORDER BY product_name`,
    [orderRow.id],
  );
  return {
    id: orderRow.id as string,
    status: orderRow.status as OrderStatus,
    total_paise: orderRow.total_paise as number,
    currency: (orderRow.currency as string).trim(),
    created_at:
      orderRow.created_at instanceof Date
        ? orderRow.created_at.toISOString()
        : String(orderRow.created_at),
    items: items.rows as OrderView['items'],
  };
}

/**
 * Cancel an order (customer action; legal from pending/payment_processing
 * only — the state machine enforces that). Emits order.cancelled so the
 * side-effect consumer releases the stock reservation.
 */
export async function cancelOrder(
  orderId: string,
  userId: string,
  correlationId: string,
): Promise<OrderView> {
  await getOrder(orderId, userId); // ownership check (404 if not theirs)
  await withTransaction(async (client) => {
    const result = await applyTransition(client, orderId, 'cancelled', {
      reason: 'cancelled by customer',
    });
    await writeOutboxEvent(client, {
      type: 'order.cancelled',
      aggregateType: 'order',
      aggregateId: orderId,
      payload: { order_id: orderId, user_id: result.userId },
      correlationId,
    });
  });
  return getOrder(orderId, userId);
}

/** Admin: advance fulfilment (paid->processing->shipped->delivered). */
export async function adminSetStatus(
  orderId: string,
  to: OrderStatus,
  correlationId: string,
): Promise<OrderView> {
  await withTransaction(async (client) => {
    await applyTransition(client, orderId, to, { reason: 'set by admin' });
    // Fulfilment steps don't emit events today (no notification is defined
    // for them); refunds go through the dedicated refund flow instead.
    void correlationId;
  });
  return getOrder(orderId, null);
}
