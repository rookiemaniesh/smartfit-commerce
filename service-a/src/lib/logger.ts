// Structured JSON logging via pino. Every log line is machine-parseable and
// carries the correlation id when emitted through a request/job child
// logger — the same id travels to Service B in the BullMQ payload, so one
// user action can be traced across both services.
import { pino } from 'pino';
import { config } from '../config.js';

export const logger = pino({
  level: config.LOG_LEVEL,
  base: { service: 'service-a' },
  // ISO timestamps are greppable and unambiguous across machines/timezones.
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    // Belt-and-braces: never let credentials leak into logs even if a whole
    // request/config object gets logged by mistake.
    paths: ['req.headers.authorization', 'password', '*.password', '*.password_hash'],
    censor: '[redacted]',
  },
});
