// Thin Razorpay REST client. Hand-rolled over the official SDK for one
// reason: explicit, non-negotiable timeouts. The SDK doesn't surface
// request timeouts cleanly, and "no unbounded waits on external calls" is
// a hard requirement here — a hung payment-gateway call must fail fast,
// not pin a request handler. The API surface we need is two endpoints, so
// the SDK buys little.
import { config, requireConfigured } from '../../config.js';
import { ServiceUnavailableError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';

const BASE_URL = 'https://api.razorpay.com/v1';
const TIMEOUT_MS = 10_000;

/** Authenticated POST to the Razorpay API with a hard timeout. */
async function razorpayPost<T>(path: string, body: Record<string, unknown>): Promise<T> {
  requireConfigured('Payments', ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET']);
  const auth = Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString(
    'base64',
  );
  let response: Response;
  try {
    response = await fetch(`${BASE_URL}${path}`, {
      method: 'POST',
      headers: { authorization: `Basic ${auth}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    // Timeout or network failure: the gateway is unreachable, not the
    // client's fault — surface as a 503 the frontend can message clearly.
    logger.error({ err: (err as Error).message, path }, 'razorpay request failed');
    throw new ServiceUnavailableError(
      'PAYMENT_GATEWAY_UNAVAILABLE',
      'The payment gateway is not reachable right now; please try again shortly',
    );
  }
  const payload = (await response.json().catch(() => ({}))) as T & {
    error?: { code?: string; description?: string };
  };
  if (!response.ok) {
    logger.error({ status: response.status, error: payload.error, path }, 'razorpay API error');
    throw new ServiceUnavailableError(
      'PAYMENT_GATEWAY_ERROR',
      payload.error?.description ?? 'The payment gateway rejected the request',
    );
  }
  return payload;
}

export interface RazorpayOrder {
  id: string;
  amount: number;
  currency: string;
  status: string;
}

/**
 * Create a Razorpay order for a local order. `receipt` carries our order id
 * so gateway records always trace back to exactly one local order.
 */
export function createRazorpayOrder(
  localOrderId: string,
  amountPaise: number,
  currency: string,
): Promise<RazorpayOrder> {
  return razorpayPost<RazorpayOrder>('/orders', {
    amount: amountPaise,
    currency,
    receipt: localOrderId,
  });
}

export interface RazorpayRefund {
  id: string;
  payment_id: string;
  amount: number;
  status: string;
}

/**
 * Trigger a full refund of a captured payment. Razorpay itself rejects a
 * second full refund of the same payment, which backstops accidental
 * double-triggering; state only changes when refund.processed arrives via
 * webhook.
 */
export function refundPayment(razorpayPaymentId: string): Promise<RazorpayRefund> {
  return razorpayPost<RazorpayRefund>(`/payments/${razorpayPaymentId}/refund`, {});
}
