// Cart domain: one persistent cart per user, upsert semantics per variant.
import { pool } from '../../lib/db.js';
import { NotFoundError, UnprocessableError } from '../../lib/errors.js';

export interface CartView {
  items: {
    variant_id: string;
    quantity: number;
    sku: string;
    size: string;
    color: string;
    product_id: string;
    product_name: string;
    unit_price_paise: number;
    line_total_paise: number;
  }[];
  total_paise: number;
  currency: string;
}

/** Get (creating on first use) the user's cart id. */
async function ensureCart(userId: string): Promise<string> {
  // Upsert instead of SELECT-then-INSERT: two concurrent first-adds both get
  // the same cart, refereed by the UNIQUE(user_id) constraint.
  const result = await pool.query(
    `INSERT INTO carts (user_id) VALUES ($1)
     ON CONFLICT (user_id) DO UPDATE SET updated_at = now()
     RETURNING id`,
    [userId],
  );
  return result.rows[0].id as string;
}

/** Read the cart with product details and totals. */
export async function getCart(userId: string): Promise<CartView> {
  const result = await pool.query(
    `SELECT ci.variant_id, ci.quantity, v.sku, v.size, v.color, v.price_paise, v.currency,
            p.id AS product_id, p.name AS product_name
     FROM carts c
     JOIN cart_items ci ON ci.cart_id = c.id
     JOIN product_variants v ON v.id = ci.variant_id
     JOIN products p ON p.id = v.product_id
     WHERE c.user_id = $1
     ORDER BY v.sku`,
    [userId],
  );
  const items = result.rows.map((row) => ({
    variant_id: row.variant_id as string,
    quantity: row.quantity as number,
    sku: row.sku as string,
    size: row.size as string,
    color: row.color as string,
    product_id: row.product_id as string,
    product_name: row.product_name as string,
    unit_price_paise: row.price_paise as number,
    line_total_paise: (row.price_paise as number) * (row.quantity as number),
  }));
  return {
    items,
    total_paise: items.reduce((sum, i) => sum + i.line_total_paise, 0),
    currency: (result.rows[0]?.currency as string | undefined)?.trim() ?? 'INR',
  };
}

/**
 * Put a variant into the cart at an absolute quantity (idempotent upsert —
 * "set quantity to N", not "add N", so client retries can't inflate carts).
 */
export async function setItem(userId: string, variantId: string, quantity: number): Promise<CartView> {
  const variant = await pool.query(
    `SELECT stock_available - stock_reserved AS sellable FROM product_variants WHERE id = $1`,
    [variantId],
  );
  if (variant.rowCount === 0) throw new NotFoundError('Variant');
  // Soft check only: real enforcement happens at order creation under a row
  // lock. This just gives shoppers an early, friendly signal.
  if ((variant.rows[0].sellable as number) < quantity) {
    throw new UnprocessableError('INSUFFICIENT_STOCK', 'Not enough stock for the requested quantity');
  }
  const cartId = await ensureCart(userId);
  await pool.query(
    `INSERT INTO cart_items (cart_id, variant_id, quantity) VALUES ($1, $2, $3)
     ON CONFLICT (cart_id, variant_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
    [cartId, variantId, quantity],
  );
  return getCart(userId);
}

/** Remove a variant from the cart. Idempotent. */
export async function removeItem(userId: string, variantId: string): Promise<CartView> {
  await pool.query(
    `DELETE FROM cart_items ci USING carts c
     WHERE ci.cart_id = c.id AND c.user_id = $1 AND ci.variant_id = $2`,
    [userId, variantId],
  );
  return getCart(userId);
}

/** Empty the cart (used after successful order creation). */
export async function clearCart(userId: string): Promise<void> {
  await pool.query(
    `DELETE FROM cart_items ci USING carts c WHERE ci.cart_id = c.id AND c.user_id = $1`,
    [userId],
  );
}
