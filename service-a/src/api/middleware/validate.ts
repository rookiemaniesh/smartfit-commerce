// Zod-backed request validation middleware. Validated (and coerced) values
// replace the raw ones on the request, so handlers downstream can trust
// types instead of re-checking. Failures become a 400 VALIDATION_ERROR with
// field-level details rather than an ad-hoc message per route.
import type { RequestHandler } from 'express';
import type { ZodType } from 'zod';
import { ValidationError } from '../../lib/errors.js';

interface Schemas {
  body?: ZodType;
  params?: ZodType;
  query?: ZodType;
}

/** Build a middleware validating any of body/params/query against zod schemas. */
export function validate(schemas: Schemas): RequestHandler {
  return (req, _res, next) => {
    for (const part of ['body', 'params', 'query'] as const) {
      const schema = schemas[part];
      if (!schema) continue;
      const result = schema.safeParse(req[part]);
      if (!result.success) {
        next(
          new ValidationError(
            result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
          ),
        );
        return;
      }
      if (part === 'body') {
        req.body = result.data;
      } else {
        // Express 5 exposes params/query via getters; stash validated copies
        // where handlers can reach them without fighting the framework.
        (req as unknown as Record<string, unknown>)[`validated_${part}`] = result.data;
      }
    }
    next();
  };
}

/** Read query/params previously validated by the middleware above. */
export function validated<T>(req: unknown, part: 'params' | 'query'): T {
  return (req as Record<string, unknown>)[`validated_${part}`] as T;
}
