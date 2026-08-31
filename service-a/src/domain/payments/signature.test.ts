// Unit tests for webhook signature verification.
import { beforeAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';

process.env.RAZORPAY_WEBHOOK_SECRET = 'unit-test-secret';
let verifySignature: typeof import('./webhookProcessor.js').verifySignature;

beforeAll(async () => {
  // Import after setting the env var so config picks it up.
  ({ verifySignature } = await import('./webhookProcessor.js'));
});

/** Sign a body the way Razorpay does. */
function sign(body: string, secret = 'unit-test-secret'): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

describe('verifySignature', () => {
  const body = Buffer.from('{"event":"payment.captured"}');

  it('accepts a valid signature', () => {
    expect(() => verifySignature(body, sign(body.toString()))).not.toThrow();
  });

  it('rejects a missing signature', () => {
    expect(() => verifySignature(body, undefined)).toThrow(/signature/i);
  });

  it('rejects a signature made with the wrong secret', () => {
    expect(() => verifySignature(body, sign(body.toString(), 'wrong'))).toThrow(/invalid/i);
  });

  it('rejects a signature over different bytes', () => {
    expect(() => verifySignature(Buffer.from('{"event":"tampered"}'), sign(body.toString()))).toThrow(
      /invalid/i,
    );
  });

  it('rejects malformed (wrong-length) signatures without crashing', () => {
    expect(() => verifySignature(body, 'deadbeef')).toThrow(/invalid/i);
  });
});
