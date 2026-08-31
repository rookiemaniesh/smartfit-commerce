// Order endpoints. Creation requires a client-generated Idempotency-Key
// header (see createOrder for why client-generated).
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { validate, validated } from '../middleware/validate.js';
import { ValidationError } from '../../lib/errors.js';
import * as orders from '../../domain/orders/service.js';
import * as payments from '../../domain/payments/service.js';

export const ordersRouter = Router();
ordersRouter.use(requireAuth);

const idParams = z.object({ id: z.uuid() });
const keySchema = z.uuid();

/** POST /orders — create an order from the cart, idempotently. */
ordersRouter.post('/', async (req, res) => {
  const key = keySchema.safeParse(req.headers['idempotency-key']);
  if (!key.success) {
    throw new ValidationError([
      { path: 'headers.idempotency-key', message: 'Idempotency-Key header must be a UUID' },
    ]);
  }
  const { order, replayed } = await orders.createOrder(req.user!.id, key.data, req.body ?? {});
  // 200 (not 201) on replay signals "this is the original result, not a new
  // resource"; the header makes it explicit for debugging.
  res.setHeader('idempotency-replayed', String(replayed));
  res.status(replayed ? 200 : 201).json({ order });
});

/** POST /orders/:id/pay — create/reuse a Razorpay order and return the
 * parameters the frontend checkout needs. Safe to call again after a
 * payment failure (retry path) or repeat (returns the same gateway order). */
ordersRouter.post('/:id/pay', validate({ params: idParams }), async (req, res) => {
  const { id } = validated<z.infer<typeof idParams>>(req, 'params');
  res.json(await payments.initiatePayment(id, req.user!.id));
});

/** GET /orders — the caller's order history. */
ordersRouter.get('/', async (req, res) => {
  res.json({ orders: await orders.listOrders(req.user!.id) });
});

/** GET /orders/:id — one order with items. */
ordersRouter.get('/:id', validate({ params: idParams }), async (req, res) => {
  const { id } = validated<z.infer<typeof idParams>>(req, 'params');
  res.json({ order: await orders.getOrder(id, req.user!.id) });
});

/** POST /orders/:id/cancel — cancel while still unpaid. */
ordersRouter.post('/:id/cancel', validate({ params: idParams }), async (req, res) => {
  const { id } = validated<z.infer<typeof idParams>>(req, 'params');
  res.json({ order: await orders.cancelOrder(id, req.user!.id, String(req.id)) });
});
