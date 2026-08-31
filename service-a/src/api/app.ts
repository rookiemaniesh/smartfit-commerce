// Express app assembly. Kept separate from server.ts so tests can build the
// app without binding a port.
import express from 'express';
import { requestContext } from './middleware/requestContext.js';
import { errorHandler } from './middleware/errorHandler.js';
import { authRouter } from './routes/auth.js';
import { catalogRouter } from './routes/catalog.js';
import { cartRouter } from './routes/cart.js';
import { adminRouter } from './routes/admin.js';
import { ordersRouter } from './routes/orders.js';
import { pool } from '../lib/db.js';
import { redis } from '../lib/redis.js';

/** Build the fully-wired Express application. */
export function buildApp(): express.Express {
  const app = express();
  // Trust the first proxy hop so req.ip is the client, not the container
  // network gateway — rate limiting keys on it.
  app.set('trust proxy', 1);
  app.use(requestContext);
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

  app.use('/auth', authRouter);
  app.use('/products', catalogRouter);
  app.use('/cart', cartRouter);
  app.use('/orders', ordersRouter);
  app.use('/admin', adminRouter);

  app.use((_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
  });
  app.use(errorHandler);
  return app;
}
