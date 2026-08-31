// Token issuing/verification. Access tokens are short-lived JWTs verified
// statelessly on every request. Refresh tokens are ALSO JWTs (per the API
// contract) but additionally stored as a SHA-256 hash in Postgres — the JWT
// alone is deliberately not enough, because refresh tokens are long-lived
// and must be revocable (logout, rotation, theft response), which stateless
// JWTs cannot do on their own. Hashing means a DB leak doesn't leak usable
// tokens.
import { createHash, randomUUID } from 'node:crypto';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { config, requireConfigured } from '../../config.js';
import { UnauthorizedError } from '../../lib/errors.js';

export interface AccessClaims {
  sub: string;
  role: 'customer' | 'admin';
}

/** Sign a short-lived access JWT for a user. */
export function signAccessToken(userId: string, role: 'customer' | 'admin'): string {
  requireConfigured('Authentication', ['JWT_ACCESS_SECRET']);
  return jwt.sign({ role }, config.JWT_ACCESS_SECRET as string, {
    subject: userId,
    expiresIn: config.ACCESS_TOKEN_TTL,
  } as SignOptions);
}

/** Verify an access JWT, returning its claims or throwing 401. */
export function verifyAccessToken(token: string): AccessClaims {
  requireConfigured('Authentication', ['JWT_ACCESS_SECRET']);
  try {
    const payload = jwt.verify(token, config.JWT_ACCESS_SECRET as string) as jwt.JwtPayload;
    return { sub: payload.sub as string, role: payload.role as AccessClaims['role'] };
  } catch {
    // Expired and malformed tokens get the same response on purpose: the
    // client's remedy (refresh or re-login) is identical either way.
    throw new UnauthorizedError('Invalid or expired access token');
  }
}

/** Sign a refresh JWT; returns the token plus its jti and storable hash. */
export function signRefreshToken(userId: string): {
  token: string;
  jti: string;
  tokenHash: string;
  expiresAt: Date;
} {
  requireConfigured('Authentication', ['JWT_REFRESH_SECRET']);
  const jti = randomUUID();
  const expiresAt = new Date(Date.now() + config.REFRESH_TOKEN_TTL_DAYS * 24 * 3600 * 1000);
  const token = jwt.sign({}, config.JWT_REFRESH_SECRET as string, {
    subject: userId,
    jwtid: jti,
    expiresIn: `${config.REFRESH_TOKEN_TTL_DAYS}d`,
  } as SignOptions);
  return { token, jti, tokenHash: hashToken(token), expiresAt };
}

/** Verify a refresh JWT signature/expiry; DB checks happen in the service. */
export function verifyRefreshToken(token: string): { sub: string } {
  requireConfigured('Authentication', ['JWT_REFRESH_SECRET']);
  try {
    const payload = jwt.verify(token, config.JWT_REFRESH_SECRET as string) as jwt.JwtPayload;
    return { sub: payload.sub as string };
  } catch {
    throw new UnauthorizedError('Invalid or expired refresh token');
  }
}

/** SHA-256 of a token — what we persist instead of the token itself. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
