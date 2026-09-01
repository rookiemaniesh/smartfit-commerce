// Prometheus metrics for the API process. One registry, default process
// metrics, plus the two signals every HTTP service needs: latency
// histogram and request count by status — the raw material for the
// Grafana request-rate / error-rate / p95 panels.
import { collectDefaultMetrics, Counter, Histogram, Registry } from 'prom-client';
import type { RequestHandler } from 'express';

export const registry = new Registry();
collectDefaultMetrics({ register: registry });

export const httpRequestDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request latency',
  labelNames: ['method', 'route', 'status_code'],
  // Buckets tuned for an API that should answer in tens of ms but may
  // touch external services: sub-10ms through 10s.
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});

export const httpRequestsTotal = new Counter({
  name: 'http_requests_total',
  help: 'HTTP requests by status code',
  labelNames: ['method', 'route', 'status_code'],
  registers: [registry],
});

/**
 * Measure every request. The route label uses the matched Express route
 * pattern (e.g. /orders/:id), never the raw URL — raw URLs with UUIDs in
 * them would explode label cardinality.
 */
export const metricsMiddleware: RequestHandler = (req, res, next) => {
  const end = httpRequestDuration.startTimer();
  res.on('finish', () => {
    const route = req.route
      ? `${req.baseUrl}${(req.route as { path: string }).path}`
      : (req.baseUrl || 'unmatched');
    const labels = {
      method: req.method,
      route,
      status_code: String(res.statusCode),
    };
    end(labels);
    httpRequestsTotal.inc(labels);
  });
  next();
};

/** GET /metrics handler for this process's registry. */
export function metricsHandler(reg: Registry = registry): RequestHandler {
  return async (_req, res) => {
    res.setHeader('content-type', reg.contentType);
    res.send(await reg.metrics());
  };
}
