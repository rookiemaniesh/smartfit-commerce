// Auth use-cases: register, login, refresh (with rotation), logout.
import bcrypt from 'bcryptjs';
import { pool } from '../../lib/db.js';
import { ConflictError, UnauthorizedError } from '../../lib/errors.js';
import {
  hashToken,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from './tokens.js';

// Cost 12 keeps a single hash ~100-250ms: slow enough to blunt offline
// cracking of a leaked DB, fast enough not to hurt login UX.
const BCRYPT_ROUNDS = 12;

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

/** Issue a fresh access+refresh pair and persist the refresh token hash. */
async function issueTokens(userId: string, role: 'customer' | 'admin'): Promise<TokenPair> {
  const refresh = signRefreshToken(userId);
  await pool.query(
    `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, $4)`,
    [refresh.jti, userId, refresh.tokenHash, refresh.expiresAt],
  );
  return { accessToken: signAccessToken(userId, role), refreshToken: refresh.token };
}

/** Create a user account (always role=customer; admins are seeded/promoted). */
export async function register(email: string, password: string): Promise<TokenPair & { userId: string }> {
  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  // Rely on the DB unique index rather than SELECT-then-INSERT: two
  // concurrent registrations for the same email can't both win a race the
  // constraint referees.
  let userId: string;
  try {
    const result = await pool.query(
      `INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id`,
      [email, passwordHash],
    );
    userId = result.rows[0].id as string;
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      throw new ConflictError('EMAIL_TAKEN', 'An account with this email already exists');
    }
    throw err;
  }
  return { userId, ...(await issueTokens(userId, 'customer')) };
}

/** Verify credentials and issue tokens. */
export async function login(email: string, password: string): Promise<TokenPair> {
  const result = await pool.query(
    `SELECT id, password_hash, role FROM users WHERE lower(email) = lower($1)`,
    [email],
  );
  const user = result.rows[0] as { id: string; password_hash: string; role: 'customer' | 'admin' } | undefined;
  // Same error for "no such user" and "wrong password": don't let the login
  // endpoint double as an email-enumeration oracle.
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    throw new UnauthorizedError('Invalid email or password');
  }
  return issueTokens(user.id, user.role);
}

/**
 * Rotate a refresh token: verify the JWT, check the stored hash is live,
 * revoke it, and issue a new pair. Rotation means a stolen refresh token
 * dies the moment either the thief or the owner uses it — the second use
 * hits a revoked row and fails loudly.
 */
export async function refresh(refreshToken: string): Promise<TokenPair> {
  const { sub } = verifyRefreshToken(refreshToken);
  const tokenHash = hashToken(refreshToken);
  // Atomically claim the token: only one concurrent refresh can win.
  const revoked = await pool.query(
    `UPDATE refresh_tokens SET revoked_at = now()
     WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
     RETURNING user_id`,
    [tokenHash],
  );
  if (revoked.rowCount === 0) {
    throw new UnauthorizedError('Refresh token is no longer valid');
  }
  const roleResult = await pool.query(`SELECT role FROM users WHERE id = $1`, [sub]);
  return issueTokens(sub, roleResult.rows[0].role as 'customer' | 'admin');
}

/** Revoke a refresh token (logout). Succeeds silently if already revoked. */
export async function logout(refreshToken: string): Promise<void> {
  await pool.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1`, [
    hashToken(refreshToken),
  ]);
}
