// Request logging + correlation ids. Every request gets an id (honouring an
// incoming X-Request-Id so upstream callers can stitch traces together),
// the id is echoed back in the response and attached to req.log — and later
// carried into BullMQ job payloads, so a single user action is traceable
// from the HTTP edge through the outbox into Service B's logs.
import { randomUUID } from 'node:crypto';
import { pinoHttp } from 'pino-http';
import type { RequestHandler } from 'express';
import { logger } from '../../lib/logger.js';

export const requestContext: RequestHandler = pinoHttp({
  logger,
  genReqId: (req, res) => {
    const id = (req.headers['x-request-id'] as string | undefined) ?? randomUUID();
    res.setHeader('x-request-id', id);
    return id;
  },
  // Health and metrics probes are noise at info level.
  customLogLevel: (req, res) =>
    req.url === '/health' || req.url === '/metrics'
      ? 'debug'
      : res.statusCode >= 500
        ? 'error'
        : 'info',
});
