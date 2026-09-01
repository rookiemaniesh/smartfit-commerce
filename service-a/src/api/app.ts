// Express app assembly. Kept separate from server.ts so tests can build the
// app without binding a port.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { parse as parseYaml } from 'yaml';
import { requestContext } from './middleware/requestContext.js';
import { errorHandler } from './middleware/errorHandler.js';
import { authRouter } from './routes/auth.js';
import { catalogRouter } from './routes/catalog.js';
import { cartRouter } from './routes/cart.js';
import { adminRouter } from './routes/admin.js';
import { ordersRouter } from './routes/orders.js';
import { tryonRouter } from './routes/tryon.js';
import { webhooksRouter } from './routes/webhooks.js';
import { authLimiter, publicLimiter } from './middleware/rateLimit.js';
import { metricsHandler, metricsMiddleware } from '../lib/metrics.js';
import { pool } from '../lib/db.js';
import { redis } from '../lib/redis.js';

/** Build the fully-wired Express application. */
export function buildApp(): express.Express {
  const app = express();
  // Trust the first proxy hop so req.ip is the client, not the container
  // network gateway — rate limiting keys on it.
  app.set('trust proxy', 1);
  app.use(requestContext);
  app.use(metricsMiddleware);
  // Webhooks mount before the JSON parser (signature needs raw bytes) and
  // before rate limiting — a limited webhook would make Razorpay retry into
  // the same limiter; signature verification already gates abuse there.
  app.use('/webhooks', webhooksRouter);
  app.use(express.json({ limit: '100kb' }));

  /** Liveness/readiness: reports dependency reachability without failing hard. */
  app.get('/health', async (_req, res) => {
    const [db, cache] = await Promise.all([
      pool.query('SELECT 1').then(() => 'ok').catch(() => 'down'),
      redis.ping().then(() => 'ok').catch(() => 'down'),
    ]);
    const healthy = db === 'ok' && cache === 'ok';
    res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'degraded', postgres: db, redis: cache });
  });

  /** Prometheus scrape endpoint for the API process. */
  app.get('/metrics', metricsHandler());

  // Interactive API docs from the hand-maintained OpenAPI contract.
  const openapiPath = ['openapi.yaml', '../openapi.yaml']
    .map((p) => path.resolve(process.cwd(), p))
    .find((p) => {
      try {
        readFileSync(p);
        return true;
      } catch {
        return false;
      }
    });
  if (openapiPath) {
    const spec = parseYaml(readFileSync(openapiPath, 'utf8')) as Record<string, unknown>;
    app.use('/docs', swaggerUi.serve, swaggerUi.setup(spec));
  }

  app.use(publicLimiter);
  app.use('/auth', authLimiter, authRouter);
  app.use('/products', catalogRouter);
  app.use('/cart', cartRouter);
  app.use('/orders', ordersRouter);
  app.use('/tryon', tryonRouter);
  app.use('/admin', adminRouter);

  app.use((_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
  });
  app.use(errorHandler);
  return app;
}
