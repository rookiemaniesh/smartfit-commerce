// Razorpay webhook endpoint. Mounted with express.raw BEFORE the global
// JSON parser because signature verification needs the exact raw bytes —
// re-serialised JSON is not guaranteed byte-identical.
import { Router, raw } from 'express';
import { ValidationError } from '../../lib/errors.js';
import {
  processWebhookEvent,
  verifySignature,
} from '../../domain/payments/webhookProcessor.js';

export const webhooksRouter = Router();

/** POST /webhooks/razorpay — verified, idempotent event intake. */
webhooksRouter.post('/razorpay', raw({ type: 'application/json' }), async (req, res) => {
  verifySignature(req.body as Buffer, req.headers['x-razorpay-signature'] as string | undefined);
  const eventId = req.headers['x-razorpay-event-id'] as string | undefined;
  if (!eventId) {
    throw new ValidationError([{ path: 'headers.x-razorpay-event-id', message: 'required' }]);
  }
  const payload = JSON.parse((req.body as Buffer).toString('utf8'));
  const outcome = await processWebhookEvent(eventId, payload, String(req.id));
  // Always 200 once verified & deduped — any non-2xx makes Razorpay retry.
  res.json({ status: outcome });
});
