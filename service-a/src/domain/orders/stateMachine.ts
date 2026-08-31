// The order state machine, defined as data and enforced in one place.
// Every status change in the system goes through applyTransition, which
// locks the order row, validates the edge, records audit history, and runs
// inside the caller's transaction — so an invalid transition can never be
// half-applied, and callers (HTTP handlers, webhook processing, queue
// consumers) cannot bypass the rules by writing status directly.
import type pg from 'pg';
import { ConflictError, NotFoundError } from '../../lib/errors.js';

export type OrderStatus =
  | 'pending'
  | 'payment_processing'
  | 'payment_failed'
  | 'paid'
  | 'processing'
  | 'shipped'
  | 'delivered'
  | 'refunded'
  | 'cancelled';

// Single source of truth for legal edges (mirrors the CHECK constraint's
// value set; the edges themselves live here because SQL CHECKs can't see
// the previous value).
const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ['payment_processing', 'cancelled'],
  payment_processing: ['paid', 'payment_failed', 'cancelled'],
  // payment_failed -> pending lets the customer retry payment on the same
  // order instead of building a new one.
  payment_failed: ['pending', 'cancelled'],
  paid: ['processing', 'refunded'],
  processing: ['shipped', 'refunded'],
  shipped: ['delivered', 'refunded'],
  delivered: ['refunded'],
  refunded: [],
  cancelled: [],
};

/** Pure check: is from -> to a legal edge? */
export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

/** Pure assertion used by applyTransition and unit-tested directly. */
export function assertTransition(from: OrderStatus, to: OrderStatus): void {
  if (!canTransition(from, to)) {
    throw new ConflictError(
      'INVALID_TRANSITION',
      `Order cannot move from '${from}' to '${to}'`,
    );
  }
}

export interface TransitionResult {
  from: OrderStatus;
  to: OrderStatus;
  userId: string;
  totalPaise: number;
}

/**
 * Apply a transition to an order inside the caller's transaction.
 * SELECT ... FOR UPDATE serialises concurrent transitions on the same
 * order: two racing webhooks/requests queue up, and the loser re-reads the
 * new state and fails the edge check instead of double-applying.
 *
 * `noopIfAlready` supports idempotent event processing: if a retried
 * webhook finds the order already in the target state, that's success, not
 * a conflict.
 */
export async function applyTransition(
  client: pg.PoolClient,
  orderId: string,
  to: OrderStatus,
  opts: { reason?: string; noopIfAlready?: boolean } = {},
): Promise<TransitionResult & { noop?: boolean }> {
  const result = await client.query(
    `SELECT status, user_id, total_paise FROM orders WHERE id = $1 FOR UPDATE`,
    [orderId],
  );
  if (result.rowCount === 0) throw new NotFoundError('Order');
  const from = result.rows[0].status as OrderStatus;
  const userId = result.rows[0].user_id as string;
  const totalPaise = result.rows[0].total_paise as number;
  if (opts.noopIfAlready && from === to) {
    return { from, to, userId, totalPaise, noop: true };
  }
  assertTransition(from, to);
  await client.query(`UPDATE orders SET status = $2 WHERE id = $1`, [orderId, to]);
  await client.query(
    `INSERT INTO order_status_history (order_id, from_status, to_status, reason)
     VALUES ($1, $2, $3, $4)`,
    [orderId, from, to, opts.reason ?? null],
  );
  return { from, to, userId, totalPaise };
}
