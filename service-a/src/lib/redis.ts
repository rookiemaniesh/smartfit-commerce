// Shared Redis connections. BullMQ requires maxRetriesPerRequest: null on
// its blocking connections; the same client also backs rate limiting and
// the product cache. lazyConnect keeps startup resilient: a Redis outage
// degrades queue-dependent features rather than preventing boot.
import { Redis } from 'ioredis';
import { config } from '../config.js';
import { logger } from './logger.js';

/** Create a Redis connection configured for BullMQ + general use. */
export function createRedis(): Redis {
  const client = new Redis(config.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableOfflineQueue: false,
  });
  client.on('error', (err) => logger.warn({ err: err.message }, 'redis connection error'));
  return client;
}

export const redis = createRedis();
