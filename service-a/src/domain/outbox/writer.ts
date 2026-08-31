// Outbox writer: the ONLY way events leave the transactional core. Called
// with the same client as the state change it describes, so "the DB
// committed but the event was lost" (or the reverse) cannot happen — that
// is the whole point of the outbox pattern. A separate publisher process
// moves committed rows onto BullMQ.
import type pg from 'pg';

export type OutboxEventType =
  | 'order.paid'
  | 'order.payment_failed'
  | 'order.cancelled'
  | 'order.refunded';

/** Insert an event row in the caller's transaction. */
export async function writeOutboxEvent(
  client: pg.PoolClient,
  event: {
    type: OutboxEventType;
    aggregateType: 'order';
    aggregateId: string;
    payload: Record<string, unknown>;
    correlationId: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO outbox_events (event_type, aggregate_type, aggregate_id, payload, correlation_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [event.type, event.aggregateType, event.aggregateId, event.payload, event.correlationId],
  );
}
