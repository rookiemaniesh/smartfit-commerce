// Unit tests for the pure state-machine rules. Every legal edge from the
// spec is asserted, and a sample of illegal ones (including "skipping
// ahead" and "moving out of terminal states") is rejected.
import { describe, expect, it } from 'vitest';
import { assertTransition, canTransition, type OrderStatus } from './stateMachine.js';

const LEGAL: [OrderStatus, OrderStatus][] = [
  ['pending', 'payment_processing'],
  ['pending', 'cancelled'],
  ['payment_processing', 'paid'],
  ['payment_processing', 'payment_failed'],
  ['payment_processing', 'cancelled'],
  ['payment_failed', 'pending'],
  ['payment_failed', 'cancelled'],
  ['paid', 'processing'],
  ['paid', 'refunded'],
  ['processing', 'shipped'],
  ['processing', 'refunded'],
  ['shipped', 'delivered'],
  ['shipped', 'refunded'],
  ['delivered', 'refunded'],
];

const ILLEGAL: [OrderStatus, OrderStatus][] = [
  ['pending', 'paid'], // can't skip payment processing
  ['pending', 'shipped'], // can't skip payment entirely
  ['pending', 'refunded'], // nothing to refund
  ['payment_failed', 'paid'], // must go back through pending
  ['paid', 'cancelled'], // paid orders are refunded, not cancelled
  ['cancelled', 'pending'], // terminal
  ['cancelled', 'cancelled'], // no self-loops
  ['refunded', 'paid'], // terminal
  ['delivered', 'shipped'], // no going backwards
];

describe('order state machine', () => {
  it.each(LEGAL)('allows %s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(true);
    expect(() => assertTransition(from, to)).not.toThrow();
  });

  it.each(ILLEGAL)('rejects %s -> %s', (from, to) => {
    expect(canTransition(from, to)).toBe(false);
    expect(() => assertTransition(from, to)).toThrow(/cannot move/);
  });

  it('rejects transitions with a 409-mapped error code', () => {
    try {
      assertTransition('pending', 'paid');
      expect.unreachable();
    } catch (err) {
      expect((err as { status: number }).status).toBe(409);
      expect((err as { code: string }).code).toBe('INVALID_TRANSITION');
    }
  });
});
