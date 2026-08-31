// Authenticated cart endpoints. PUT is an absolute-quantity upsert so client
// retries are naturally idempotent.
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { validate, validated } from '../middleware/validate.js';
import * as cart from '../../domain/cart/service.js';

export const cartRouter = Router();
cartRouter.use(requireAuth);

const itemBody = z.object({ variant_id: z.uuid(), quantity: z.number().int().min(1).max(10) });
const variantParams = z.object({ variantId: z.uuid() });

/** GET /cart — the caller's cart with totals. */
cartRouter.get('/', async (req, res) => {
  res.json(await cart.getCart(req.user!.id));
});

/** PUT /cart/items — set a variant's quantity in the cart. */
cartRouter.put('/items', validate({ body: itemBody }), async (req, res) => {
  const { variant_id, quantity } = req.body as z.infer<typeof itemBody>;
  res.json(await cart.setItem(req.user!.id, variant_id, quantity));
});

/** DELETE /cart/items/:variantId — remove a variant from the cart. */
cartRouter.delete('/items/:variantId', validate({ params: variantParams }), async (req, res) => {
  const { variantId } = validated<z.infer<typeof variantParams>>(req, 'params');
  res.json(await cart.removeItem(req.user!.id, variantId));
});
