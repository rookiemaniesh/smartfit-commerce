-- Up Migration

-- Queue delivery is at-least-once (BullMQ retries, publisher may re-enqueue
-- after a crash between enqueue and mark-published), so queue consumers
-- must be idempotent. Stock adjustments are not naturally idempotent —
-- "decrement by 2" applied twice is corruption — so each (order, effect) is
-- recorded here in the SAME transaction as the adjustment; a redelivered
-- job sees the row and skips.
CREATE TABLE applied_side_effects (
  order_id    uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  effect_type text NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, effect_type)
);

-- Down Migration
DROP TABLE applied_side_effects;
