// Catalog domain: product reads (Redis-cached) and admin catalog writes.
// The catalog is intentionally tiny (1-2 garments) — the engineering effort
// in this project goes into payments/queues/resilience, not catalog breadth
// — but the read path is still built like a real one: cached, invalidated
// on write, and resilient to a Redis outage.
import { pool, type Queryable } from '../../lib/db.js';
import { redis } from '../../lib/redis.js';
import { logger } from '../../lib/logger.js';
import { NotFoundError } from '../../lib/errors.js';

const CACHE_TTL_SECONDS = 60;
const LIST_CACHE_KEY = 'catalog:products';
const productCacheKey = (id: string) => `catalog:product:${id}`;

export interface Variant {
  id: string;
  sku: string;
  size: string;
  color: string;
  price_paise: number;
  currency: string;
  /** Units a customer can still buy: available minus reserved. */
  sellable: number;
}

export interface Product {
  id: string;
  name: string;
  description: string;
  image_url: string;
  variants: Variant[];
}

/** Read a JSON value from Redis, treating any cache failure as a miss. */
async function cacheGet<T>(key: string): Promise<T | null> {
  try {
    const raw = await redis.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch (err) {
    // A Redis outage must degrade to slower reads, never to errors.
    logger.warn({ err: (err as Error).message, key }, 'cache read failed');
    return null;
  }
}

/** Write a JSON value to Redis with TTL, ignoring failures. */
async function cacheSet(key: string, value: unknown): Promise<void> {
  try {
    await redis.set(key, JSON.stringify(value), 'EX', CACHE_TTL_SECONDS);
  } catch {
    /* best-effort cache */
  }
}

/** Drop catalog cache entries after any write that changes stock/catalog. */
export async function invalidateCache(productId?: string): Promise<void> {
  try {
    const keys = [LIST_CACHE_KEY, ...(productId ? [productCacheKey(productId)] : [])];
    await redis.del(...keys);
  } catch {
    /* stale-for-up-to-TTL is acceptable if Redis is flapping */
  }
}

/** Map a joined product+variants result set into Product objects. */
function groupRows(rows: Record<string, unknown>[]): Product[] {
  const byId = new Map<string, Product>();
  for (const row of rows) {
    let product = byId.get(row.id as string);
    if (!product) {
      product = {
        id: row.id as string,
        name: row.name as string,
        description: row.description as string,
        image_url: row.image_url as string,
        variants: [],
      };
      byId.set(product.id, product);
    }
    if (row.variant_id) {
      product.variants.push({
        id: row.variant_id as string,
        sku: row.sku as string,
        size: row.size as string,
        color: row.color as string,
        price_paise: row.price_paise as number,
        currency: (row.currency as string).trim(),
        sellable: (row.stock_available as number) - (row.stock_reserved as number),
      });
    }
  }
  return [...byId.values()];
}

const PRODUCT_SELECT = `
  SELECT p.id, p.name, p.description, p.image_url,
         v.id AS variant_id, v.sku, v.size, v.color, v.price_paise, v.currency,
         v.stock_available, v.stock_reserved
  FROM products p
  LEFT JOIN product_variants v ON v.product_id = p.id`;

/** List the whole catalog (cached). */
export async function listProducts(): Promise<Product[]> {
  const cached = await cacheGet<Product[]>(LIST_CACHE_KEY);
  if (cached) return cached;
  const result = await pool.query(`${PRODUCT_SELECT} ORDER BY p.created_at, v.sku`);
  const products = groupRows(result.rows);
  await cacheSet(LIST_CACHE_KEY, products);
  return products;
}

/** Fetch one product with variants (cached), 404 if absent. */
export async function getProduct(id: string): Promise<Product> {
  const cached = await cacheGet<Product>(productCacheKey(id));
  if (cached) return cached;
  const result = await pool.query(`${PRODUCT_SELECT} WHERE p.id = $1 ORDER BY v.sku`, [id]);
  const product = groupRows(result.rows)[0];
  if (!product) throw new NotFoundError('Product');
  await cacheSet(productCacheKey(id), product);
  return product;
}

/** Admin: create a product. */
export async function createProduct(input: {
  name: string;
  description: string;
  image_url: string;
}): Promise<{ id: string }> {
  const result = await pool.query(
    `INSERT INTO products (name, description, image_url) VALUES ($1, $2, $3) RETURNING id`,
    [input.name, input.description, input.image_url],
  );
  await invalidateCache();
  return { id: result.rows[0].id as string };
}

/** Admin: add a variant to a product. */
export async function createVariant(
  productId: string,
  input: { sku: string; size: string; color: string; price_paise: number; stock: number },
): Promise<{ id: string }> {
  const result = await pool.query(
    `INSERT INTO product_variants (product_id, sku, size, color, price_paise, stock_available)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [productId, input.sku, input.size, input.color, input.price_paise, input.stock],
  );
  await invalidateCache(productId);
  return { id: result.rows[0].id as string };
}

/** Admin: set absolute available stock for a variant. */
export async function setStock(variantId: string, stockAvailable: number): Promise<void> {
  const result = await pool.query(
    `UPDATE product_variants SET stock_available = $2 WHERE id = $1 RETURNING product_id`,
    [variantId, stockAvailable],
  );
  if (result.rowCount === 0) throw new NotFoundError('Variant');
  await invalidateCache(result.rows[0].product_id as string);
}

/**
 * Release a stock reservation (payment failed / order cancelled) or convert
 * it into a real decrement (order paid). Exported here because both the
 * order service and queue consumers need it; runs on the caller's
 * transaction client so it participates in their atomicity.
 */
export async function settleReservation(
  db: Queryable,
  variantId: string,
  quantity: number,
  mode: 'release' | 'commit',
): Promise<void> {
  if (mode === 'release') {
    await db.query(
      `UPDATE product_variants SET stock_reserved = stock_reserved - $2 WHERE id = $1`,
      [variantId, quantity],
    );
  } else {
    await db.query(
      `UPDATE product_variants
       SET stock_reserved = stock_reserved - $2, stock_available = stock_available - $2
       WHERE id = $1`,
      [variantId, quantity],
    );
  }
  await invalidateCache();
}
