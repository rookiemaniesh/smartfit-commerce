// Auth endpoints: register, login, refresh, logout.
import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validate.js';
import * as auth from '../../domain/auth/service.js';

export const authRouter = Router();

const credentialsSchema = z.object({
  email: z.email(),
  // A length floor beats complexity rules: long random passwords survive
  // cracking better than short "P@ssw0rd!"-style ones (NIST 800-63B).
  password: z.string().min(10).max(128),
});

const refreshSchema = z.object({ refreshToken: z.string().min(1) });

/** POST /auth/register — create an account and return a token pair. */
authRouter.post('/register', validate({ body: credentialsSchema }), async (req, res) => {
  const { email, password } = req.body as z.infer<typeof credentialsSchema>;
  const result = await auth.register(email, password);
  res.status(201).json(result);
});

/** POST /auth/login — exchange credentials for a token pair. */
authRouter.post('/login', validate({ body: credentialsSchema }), async (req, res) => {
  const { email, password } = req.body as z.infer<typeof credentialsSchema>;
  res.json(await auth.login(email, password));
});

/** POST /auth/refresh — rotate a refresh token into a new pair. */
authRouter.post('/refresh', validate({ body: refreshSchema }), async (req, res) => {
  const { refreshToken } = req.body as z.infer<typeof refreshSchema>;
  res.json(await auth.refresh(refreshToken));
});

/** POST /auth/logout — revoke a refresh token. Idempotent. */
authRouter.post('/logout', validate({ body: refreshSchema }), async (req, res) => {
  const { refreshToken } = req.body as z.infer<typeof refreshSchema>;
  await auth.logout(refreshToken);
  res.status(204).end();
});
