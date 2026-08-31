// Payment initiation and refund use-cases (webhook side lives in
// webhookProcessor.ts).
import { pool, withTransaction } from '../../lib/db.js';
import { ConflictError, NotFoundError } from '../../lib/errors.js';
import { config } from '../../config.js';
import { applyTransition } from '../orders/stateMachine.js';
import { getOrder } from '../orders/service.js';
import { createRazorpayOrder, refundPayment } from './razorpayClient.js';

export interface CheckoutParams {
  razorpay_order_id: string;
  razorpay_key_id: string;
  amount_paise: number;
  currency: string;
}

/**
 * Initiate payment for an order: create the gateway order, then move to
 * payment_processing. Idempotent-by-state: if the order is already in
 * payment_processing with a gateway order attached, the same checkout
 * params are returned instead of creating a second gateway order (which
 * would risk the customer paying against an orphaned one). From
 * payment_failed the order is first walked back to pending — the machine's
 * sanctioned retry path.
 */
export async function initiatePayment(orderId: string, userId: string): Promise<CheckoutParams> {
  const order = await pool.query(
    `SELECT id, user_id, status, total_paise, currency, razorpay_order_id
     FROM orders WHERE id = $1`,
    [orderId],
  );
  if (order.rowCount === 0 || order.rows[0].user_id !== userId) {
    throw new NotFoundError('Order');
  }
  const row = order.rows[0];

  if (row.status === 'payment_processing' && row.razorpay_order_id) {
    return {
      razorpay_order_id: row.razorpay_order_id,
      razorpay_key_id: config.RAZORPAY_KEY_ID as string,
      amount_paise: row.total_paise,
      currency: (row.currency as string).trim(),
    };
  }
  if (row.status !== 'pending' && row.status !== 'payment_failed') {
    throw new ConflictError(
      'ORDER_NOT_PAYABLE',
      `Order in status '${row.status}' cannot start payment`,
    );
  }

  // Gateway call happens BEFORE the local transition: if Razorpay is down
  // we throw a clear 503 and the order stays payable, instead of stranding
  // it in payment_processing with no gateway order to pay against.
  const rpOrder = await createRazorpayOrder(
    orderId,
    row.total_paise as number,
    (row.currency as string).trim(),
  );

  await withTransaction(async (client) => {
    if (row.status === 'payment_failed') {
      await applyTransition(client, orderId, 'pending', { reason: 'payment retry' });
    }
    await applyTransition(client, orderId, 'payment_processing', {
      reason: `razorpay order ${rpOrder.id} created`,
    });
    await client.query(`UPDATE orders SET razorpay_order_id = $2 WHERE id = $1`, [
      orderId,
      rpOrder.id,
    ]);
  });

  return {
    razorpay_order_id: rpOrder.id,
    razorpay_key_id: config.RAZORPAY_KEY_ID as string,
    amount_paise: row.total_paise,
    currency: (row.currency as string).trim(),
  };
}

/**
 * Admin-triggered full refund. Calls the gateway now; the order's state
 * changes only when refund.processed arrives via webhook — the gateway,
 * not our optimism, is the source of truth for money movement.
 */
export async function initiateRefund(orderId: string): Promise<{ refund_id: string }> {
  const order = await getOrder(orderId, null);
  if (!['paid', 'processing', 'shipped', 'delivered'].includes(order.status)) {
    throw new ConflictError(
      'ORDER_NOT_REFUNDABLE',
      `Order in status '${order.status}' cannot be refunded`,
    );
  }
  const payment = await pool.query(
    `SELECT razorpay_payment_id FROM payments WHERE order_id = $1 AND status = 'captured'`,
    [orderId],
  );
  if (payment.rowCount === 0) {
    throw new ConflictError('NO_CAPTURED_PAYMENT', 'No captured payment found for this order');
  }
  const refund = await refundPayment(payment.rows[0].razorpay_payment_id as string);
  return { refund_id: refund.id };
}
