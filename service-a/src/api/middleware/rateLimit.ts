// Redis-backed rate limiting (rate-limiter-flexible). Three tiers:
//   - public:  per-IP on everything, a broad abuse backstop
//   - auth:    stricter per-IP on credential endpoints (stuffing defence)
//   - tryon:   strict per-USER on the try-on trigger, because every try-on
//              costs real money against a paid GenAI API — this limiter is
//              a cost-control, not just an abuse control
// Each carries an in-memory insurance limiter: if Redis is down, limiting
// degrades to per-process instead of either failing open entirely or
// taking the API down with it. 429s always carry Retry-After.
import { RateLimiterMemory, RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible';
import type { RequestHandler } from 'express';
import { redis } from '../../lib/redis.js';

interface LimiterSpec {
  keyPrefix: string;
  points: number;
  durationSeconds: number;
  /** How to key a request; defaults to client IP. */
  keyOf?: (req: Parameters<RequestHandler>[0]) => string;
}

/** Build a 429-with-Retry-After middleware from a limiter spec. */
function buildLimiter(spec: LimiterSpec): RequestHandler {
  const limiter = new RateLimiterRedis({
    storeClient: redis,
    keyPrefix: `rl:${spec.keyPrefix}`,
    points: spec.points,
    duration: spec.durationSeconds,
    insuranceLimiter: new RateLimiterMemory({
      points: spec.points,
      duration: spec.durationSeconds,
    }),
  });
  return async (req, res, next) => {
    const key = spec.keyOf ? spec.keyOf(req) : (req.ip ?? 'unknown');
    try {
      await limiter.consume(key);
      next();
    } catch (rejection) {
      if (rejection instanceof RateLimiterRes) {
        const retryAfterSeconds = Math.max(1, Math.ceil(rejection.msBeforeNext / 1000));
        res.setHeader('Retry-After', String(retryAfterSeconds));
        res.status(429).json({
          error: {
            code: 'RATE_LIMITED',
            message: `Too many requests; retry in ${retryAfterSeconds}s`,
          },
        });
        return;
      }
      next(rejection as Error);
    }
  };
}

/** Broad per-IP backstop across all public endpoints. */
export const publicLimiter = buildLimiter({
  keyPrefix: 'public',
  points: 120,
  durationSeconds: 60,
});

/** Stricter per-IP limit on credential endpoints. */
export const authLimiter = buildLimiter({
  keyPrefix: 'auth',
  points: 10,
  durationSeconds: 60,
});

/** Strict per-user limit on the try-on trigger (paid API downstream). */
export const tryonLimiter = buildLimiter({
  keyPrefix: 'tryon',
  points: 5,
  durationSeconds: 3600,
  // Keyed by user, not IP: the cost driver is the account triggering paid
  // generations, and NAT'd IPs shouldn't share a budget.
  keyOf: (req) => req.user?.id ?? (req.ip ?? 'unknown'),
});
