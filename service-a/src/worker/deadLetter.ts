// Dead-letter wiring shared by all workers in this process. BullMQ keeps
// exhausted jobs in each queue's failed set; this additionally copies them
// to one aggregated 'dead-letter' queue so failed work is visible (and
// replayable) in a single place instead of silently rotting per-queue.
import type { Job, Worker } from 'bullmq';
import { deadLetterQueue } from '../lib/queues.js';
import { logger } from '../lib/logger.js';

/** Attach final-failure dead-lettering to a worker. */
export function attachDeadLetter(worker: Worker, queueName: string): void {
  worker.on('failed', (job: Job | undefined, err: Error) => {
    if (!job) return;
    const exhausted = job.attemptsMade >= (job.opts.attempts ?? 1);
    if (!exhausted) return;
    void deadLetterQueue
      .add('dead', {
        queue: queueName,
        name: job.name,
        data: job.data,
        error: err.message,
        failed_at: new Date().toISOString(),
        attempts: job.attemptsMade,
      })
      .then(() => logger.error({ queue: queueName, jobId: job.id, err: err.message }, 'job dead-lettered'))
      .catch((dlqErr: Error) =>
        logger.error({ jobId: job.id, err: dlqErr.message }, 'failed to dead-letter job'),
      );
  });
}
