// Development seed: an admin account and the deliberately tiny catalog
// (two garments with size/color variants). Idempotent — safe to re-run.
// The garment image URLs are real, publicly fetchable photos because
// Service B downloads them for VLM conditioning and the try-on call;
// replace via the admin API for your own catalog.
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { pool } from './lib/db.js';
import { logger } from './lib/logger.js';

const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL ?? 'admin@example.com';
const ADMIN_PASSWORD = process.env.SEED_ADMIN_PASSWORD ?? 'admin-dev-password';

/** Insert admin + catalog if not already present. */
async function seed(): Promise<void> {
  const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 12);
  await pool.query(
    `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'admin')
     ON CONFLICT DO NOTHING`,
    [ADMIN_EMAIL, passwordHash],
  );

  const products: {
    name: string;
    description: string;
    image_url: string;
    variants: { sku: string; size: string; color: string; price_paise: number; stock: number }[];
  }[] = [
    {
      name: 'Classic Cotton Tee',
      description: 'A plain, heavyweight cotton t-shirt with a relaxed unisex fit.',
      image_url: 'https://images.unsplash.com/photo-1521572163474-6864f9cf17ab?w=800',
      variants: [
        { sku: 'TEE-WHT-S', size: 'S', color: 'white', price_paise: 79900, stock: 25 },
        { sku: 'TEE-WHT-M', size: 'M', color: 'white', price_paise: 79900, stock: 25 },
        { sku: 'TEE-WHT-L', size: 'L', color: 'white', price_paise: 79900, stock: 25 },
      ],
    },
    {
      name: 'Floral Summer Dress',
      description: 'A light, knee-length floral dress with short sleeves.',
      image_url: 'https://images.unsplash.com/photo-1595777457583-95e059d581b8?w=800',
      variants: [
        { sku: 'DRS-FLR-S', size: 'S', color: 'floral', price_paise: 249900, stock: 10 },
        { sku: 'DRS-FLR-M', size: 'M', color: 'floral', price_paise: 249900, stock: 10 },
      ],
    },
  ];

  for (const product of products) {
    // SKU uniqueness makes the whole seed idempotent: if the first variant
    // exists, this product was seeded before.
    const exists = await pool.query(`SELECT 1 FROM product_variants WHERE sku = $1`, [
      product.variants[0]!.sku,
    ]);
    if (exists.rowCount) continue;
    const inserted = await pool.query(
      `INSERT INTO products (name, description, image_url) VALUES ($1, $2, $3) RETURNING id`,
      [product.name, product.description, product.image_url],
    );
    for (const v of product.variants) {
      await pool.query(
        `INSERT INTO product_variants (product_id, sku, size, color, price_paise, stock_available)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [inserted.rows[0].id, v.sku, v.size, v.color, v.price_paise, v.stock],
      );
    }
  }
  logger.info('seed complete');
  await pool.end();
}

void seed();
