// Terminal error middleware: converts anything thrown in a handler into the
// one error shape the whole API speaks: { error: { code, message, details } }.
// Express 5 forwards rejected promises here automatically, so handlers can
// be plain async functions with no try/catch boilerplate.
import type { ErrorRequestHandler } from 'express';
import { ApiError } from '../../lib/errors.js';

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof ApiError) {
    res.status(err.status).json({
      error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) },
    });
    return;
  }
  // requireConfigured throws plain errors tagged with code/status to avoid
  // an import cycle with the config module.
  const tagged = err as { code?: unknown; status?: unknown; message?: unknown };
  if (tagged?.code === 'CONFIG_MISSING' && typeof tagged.status === 'number') {
    res.status(tagged.status).json({ error: { code: 'CONFIG_MISSING', message: String(tagged.message) } });
    return;
  }
  // Anything else is a bug or an infrastructure failure: log it with full
  // detail, tell the client nothing internal.
  req.log?.error({ err }, 'unhandled error');
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } });
};
