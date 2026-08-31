// Public catalog reads.
import { Router } from 'express';
import { z } from 'zod';
import { validate, validated } from '../middleware/validate.js';
import * as catalog from '../../domain/catalog/service.js';

export const catalogRouter = Router();

const idParams = z.object({ id: z.uuid() });

/** GET /products — full (small) catalog with variants and sellable stock. */
catalogRouter.get('/', async (_req, res) => {
  res.json({ products: await catalog.listProducts() });
});

/** GET /products/:id — one product with variants. */
catalogRouter.get('/:id', validate({ params: idParams }), async (req, res) => {
  const { id } = validated<z.infer<typeof idParams>>(req, 'params');
  res.json(await catalog.getProduct(id));
});
