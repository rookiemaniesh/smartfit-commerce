// Prometheus metrics for the worker process: queue depths, job outcomes,
// outbox lag. Served on its own port (METRICS_PORT) since this process has
// no Express app. Gauges use prom-client's collect() hook so depth is read
// at scrape time instead of on a second polling loop.
import http from 'node:http';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';
import type { Job, Worker } from 'bullmq';
import { pool } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import {
  deadLetterQueue,
  notificationsQueue,
  sideEffectsQueue,
  tryonQueue,
} from '../lib/queues.js';

export const workerRegistry = new Registry();
collectDefaultMetrics({ register: workerRegistry });

const monitoredQueues = [tryonQueue, notificationsQueue, sideEffectsQueue, deadLetterQueue];

new Gauge({
  name: 'queue_depth',
  help: 'Jobs per queue per state',
  labelNames: ['queue', 'state'],
  registers: [workerRegistry],
  /** Read live counts from BullMQ at scrape time. */
  async collect() {
    for (const queue of monitoredQueues) {
      try {
        const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed');
        for (const [state, count] of Object.entries(counts)) {
          this.set({ queue: queue.name, state }, count);
        }
      } catch {
        // Redis down: leave stale values; the scrape itself still succeeds.
      }
    }
  },
});

new Gauge({
  name: 'outbox_unpublished_events',
  help: 'Outbox rows committed but not yet published to the queue',
  registers: [workerRegistry],
  /** Outbox lag: should hover near zero; growth means publisher trouble. */
  async collect() {
    try {
      const result = await pool.query(
        `SELECT count(*)::int AS n FROM outbox_events WHERE published_at IS NULL`,
      );
      this.set(result.rows[0].n as number);
    } catch {
      /* DB down: keep stale value */
    }
  },
});

const jobDuration = new Histogram({
  name: 'job_processing_duration_seconds',
  help: 'Queue job processing time by outcome',
  labelNames: ['queue', 'outcome'],
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 5, 15, 60, 180],
  registers: [workerRegistry],
});

const jobsTotal = new Counter({
  name: 'jobs_processed_total',
  help: 'Queue jobs by outcome',
  labelNames: ['queue', 'outcome'],
  registers: [workerRegistry],
});

/** Attach duration/outcome observation to a worker's completed/failed events. */
export function instrumentWorker(worker: Worker, queueName: string): void {
  const observe = (job: Job | undefined, outcome: 'completed' | 'failed'): void => {
    if (job?.processedOn && job.finishedOn) {
      jobDuration.observe({ queue: queueName, outcome }, (job.finishedOn - job.processedOn) / 1000);
    }
    jobsTotal.inc({ queue: queueName, outcome });
  };
  worker.on('completed', (job) => observe(job, 'completed'));
  worker.on('failed', (job) => observe(job, 'failed'));
}

/** Serve /metrics for this process; returns a close function. */
export function startMetricsServer(port: number): () => Promise<void> {
  const server = http.createServer(async (req, res) => {
    if (req.url === '/metrics') {
      res.setHeader('content-type', workerRegistry.contentType);
      res.end(await workerRegistry.metrics());
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  server.listen(port, () => logger.info({ port }, 'worker metrics server listening'));
  return () =>
    new Promise((resolve) => {
      server.close(() => resolve());
    });
}
