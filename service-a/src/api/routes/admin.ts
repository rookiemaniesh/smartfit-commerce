// Admin catalog management. All routes require the admin role.
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { validate, validated } from '../middleware/validate.js';
import * as catalog from '../../domain/catalog/service.js';
import * as orders from '../../domain/orders/service.js';
import * as payments from '../../domain/payments/service.js';

export const adminRouter = Router();
adminRouter.use(requireAuth, requireRole('admin'));

const productBody = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(5000).default(''),
  image_url: z.url(),
});

const variantBody = z.object({
  sku: z.string().min(1).max(64),
  size: z.string().min(1).max(20),
  color: z.string().min(1).max(40),
  price_paise: z.number().int().min(1),
  stock: z.number().int().min(0).default(0),
});

const idParams = z.object({ id: z.uuid() });
const statusBody = z.object({ status: z.enum(['processing', 'shipped', 'delivered']) });
const stockBody = z.object({ stock_available: z.number().int().min(0) });

/** POST /admin/products — create a product. */
adminRouter.post('/products', validate({ body: productBody }), async (req, res) => {
  res.status(201).json(await catalog.createProduct(req.body as z.infer<typeof productBody>));
});

/** POST /admin/products/:id/variants — add a variant. */
adminRouter.post(
  '/products/:id/variants',
  validate({ params: idParams, body: variantBody }),
  async (req, res) => {
    const { id } = validated<z.infer<typeof idParams>>(req, 'params');
    res.status(201).json(await catalog.createVariant(id, req.body as z.infer<typeof variantBody>));
  },
);

/** PATCH /admin/variants/:id/stock — set absolute available stock. */
adminRouter.patch(
  '/variants/:id/stock',
  validate({ params: idParams, body: stockBody }),
  async (req, res) => {
    const { id } = validated<z.infer<typeof idParams>>(req, 'params');
    await catalog.setStock(id, (req.body as z.infer<typeof stockBody>).stock_available);
    res.status(204).end();
  },
);

/** PATCH /admin/orders/:id/status — advance fulfilment; the state machine
 * rejects illegal jumps (e.g. pending -> shipped). Refunds use the
 * dedicated refund endpoint, not this one. */
adminRouter.patch(
  '/orders/:id/status',
  validate({ params: idParams, body: statusBody }),
  async (req, res) => {
    const { id } = validated<z.infer<typeof idParams>>(req, 'params');
    const { status } = req.body as z.infer<typeof statusBody>;
    res.json({ order: await orders.adminSetStatus(id, status, String(req.id)) });
  },
);

/** POST /admin/orders/:id/refund — trigger a full gateway refund; the order
 * transitions to refunded only when the refund.processed webhook lands. */
adminRouter.post('/orders/:id/refund', validate({ params: idParams }), async (req, res) => {
  const { id } = validated<z.infer<typeof idParams>>(req, 'params');
  res.status(202).json(await payments.initiateRefund(id));
});
