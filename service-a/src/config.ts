// Central, validated configuration. Every environment variable the service
// reads is declared here with a zod schema so a typo'd or missing variable
// surfaces as one clear startup/usage error instead of an undefined deep in
// a request handler.
//
// Secrets (Razorpay, SMTP, JWT) are intentionally OPTIONAL at boot: the
// store must come up and serve browsing/cart traffic even when a paid
// integration is unconfigured. Features that need a missing secret fail
// fast per-request with a 503 CONFIG_MISSING error (see requireConfigured).
import 'dotenv/config';
import { z } from 'zod';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().default('postgres://tryon:tryon@localhost:5432/tryon'),
  REDIS_URL: z.string().default('redis://localhost:6379'),

  JWT_ACCESS_SECRET: z.string().min(16).optional(),
  JWT_REFRESH_SECRET: z.string().min(16).optional(),
  ACCESS_TOKEN_TTL: z.string().default('15m'),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().default(30),

  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),

  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  EMAIL_FROM: z.string().default('orders@example.com'),

  UPLOADS_DIR: z.string().default('/data/uploads'),
  TRYON_WORKER_HEALTH_URL: z.string().default('http://localhost:8000/health'),

  LOG_LEVEL: z.string().default('info'),
  METRICS_PORT: z.coerce.number().int().default(3002),
});

// Parsed once at module load; a malformed environment kills the process at
// startup, which is the cheapest possible place to fail.
export const config = EnvSchema.parse(process.env);

/**
 * Assert that the named config values are present, throwing a ConfigError
 * (mapped to HTTP 503) otherwise. Used by handlers that depend on optional
 * secrets so an unconfigured integration degrades that one feature instead
 * of crashing the process at boot.
 */
export function requireConfigured<K extends keyof typeof config>(
  feature: string,
  keys: K[],
): void {
  const missing = keys.filter((k) => config[k] === undefined || config[k] === '');
  if (missing.length > 0) {
    // Lazy import would create a cycle; ConfigMissingError lives in errors.ts
    // and is looked up structurally by the error handler via `code`.
    const err = new Error(
      `${feature} is not configured on this deployment (missing: ${missing.join(', ')})`,
    ) as Error & { code: string; status: number };
    err.code = 'CONFIG_MISSING';
    err.status = 503;
    throw err;
  }
}
