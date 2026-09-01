// Try-on endpoints: upload + trigger (strictly rate limited — each job
// spends real money downstream), status polling, and history.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { tryonLimiter } from '../middleware/rateLimit.js';
import { validate, validated } from '../middleware/validate.js';
import { ValidationError } from '../../lib/errors.js';
import { config } from '../../config.js';
import * as tryon from '../../domain/tryon/service.js';

export const tryonRouter = Router();
tryonRouter.use(requireAuth);

// Ensure the shared uploads volume path exists before multer needs it.
mkdirSync(config.UPLOADS_DIR, { recursive: true });

const ALLOWED_TYPES: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

// Disk storage straight onto the shared volume Service B mounts too —
// the job payload carries the path, not the bytes.
const upload = multer({
  storage: multer.diskStorage({
    destination: config.UPLOADS_DIR,
    filename: (_req, file, cb) => {
      // Never trust client filenames: random name + whitelisted extension.
      cb(null, `person-${randomUUID()}${ALLOWED_TYPES[file.mimetype] ?? '.bin'}`);
    },
  }),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_TYPES[file.mimetype]) {
      cb(new ValidationError([{ path: 'photo', message: 'photo must be JPEG, PNG or WebP' }]));
      return;
    }
    cb(null, true);
  },
});

const triggerBody = z.object({ product_id: z.uuid() });
const idParams = z.object({ id: z.uuid() });

/**
 * POST /tryon — multipart {photo, product_id}. Rate limiter runs BEFORE the
 * upload middleware so an over-quota user doesn't cost us disk writes.
 */
tryonRouter.post('/', tryonLimiter, upload.single('photo'), async (req, res) => {
  const body = triggerBody.safeParse(req.body);
  if (!body.success) {
    throw new ValidationError([{ path: 'product_id', message: 'product_id (uuid) is required' }]);
  }
  if (!req.file) {
    throw new ValidationError([{ path: 'photo', message: 'a photo file is required' }]);
  }
  const job = await tryon.createTryonJob(
    req.user!.id,
    body.data.product_id,
    path.join(config.UPLOADS_DIR, req.file.filename),
    String(req.id),
  );
  res.status(202).json({ job });
});

/** GET /tryon — the caller's recent jobs. */
tryonRouter.get('/', async (req, res) => {
  res.json({ jobs: await tryon.listTryonJobs(req.user!.id) });
});

/** GET /tryon/:id — poll one job's status/result. */
tryonRouter.get('/:id', validate({ params: idParams }), async (req, res) => {
  const { id } = validated<z.infer<typeof idParams>>(req, 'params');
  res.json({ job: await tryon.getTryonJob(id, req.user!.id) });
});
