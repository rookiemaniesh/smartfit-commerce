// AuthN/AuthZ middleware. requireAuth verifies the Bearer access token and
// attaches req.user; requireRole layers RBAC on top. Kept as middleware so
// route files declare their protection level declaratively.
import type { RequestHandler } from 'express';
import { ForbiddenError, UnauthorizedError } from '../../lib/errors.js';
import { verifyAccessToken } from '../../domain/auth/tokens.js';

/** Require a valid Bearer access token; attaches { id, role } to req.user. */
export const requireAuth: RequestHandler = (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    next(new UnauthorizedError('Missing Bearer token'));
    return;
  }
  const claims = verifyAccessToken(header.slice('Bearer '.length));
  req.user = { id: claims.sub, role: claims.role };
  next();
};

/** Require that the authenticated user has the given role. */
export function requireRole(role: 'admin'): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) {
      next(new UnauthorizedError());
    } else if (req.user.role !== role) {
      next(new ForbiddenError());
    } else {
      next();
    }
  };
}
