// One error vocabulary for the whole API. Every error response has the
// shape { error: { code, message, details? } } — clients branch on `code`,
// humans read `message`, and `details` carries structured validation info.

/** Base class for errors that map directly to an HTTP response. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** 400 — malformed input that failed schema validation. */
export class ValidationError extends ApiError {
  constructor(details: unknown) {
    super(400, 'VALIDATION_ERROR', 'Request validation failed', details);
  }
}

/** 401 — missing/invalid credentials or token. */
export class UnauthorizedError extends ApiError {
  constructor(message = 'Authentication required') {
    super(401, 'UNAUTHORIZED', message);
  }
}

/** 403 — authenticated but not allowed (RBAC). */
export class ForbiddenError extends ApiError {
  constructor(message = 'You do not have permission to do that') {
    super(403, 'FORBIDDEN', message);
  }
}

/** 404 — resource genuinely absent (or not visible to this user). */
export class NotFoundError extends ApiError {
  constructor(resource: string) {
    super(404, 'NOT_FOUND', `${resource} not found`);
  }
}

/** 409 — request conflicts with current state (e.g. illegal order transition). */
export class ConflictError extends ApiError {
  constructor(code: string, message: string) {
    super(409, code, message);
  }
}

/** 422 — well-formed but semantically unusable (e.g. idempotency key reuse). */
export class UnprocessableError extends ApiError {
  constructor(code: string, message: string) {
    super(422, code, message);
  }
}

/** 503 — a dependency of this feature is down or unconfigured. */
export class ServiceUnavailableError extends ApiError {
  constructor(code: string, message: string) {
    super(503, code, message);
  }
}
