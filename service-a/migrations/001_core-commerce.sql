-- Up Migration

-- Schema for the transactional core. Decided up front (before business
-- logic) because idempotency and the outbox are structural: retrofitting
-- them onto a working payment flow is the painful path.

-- Reusable trigger to keep updated_at honest without app-side bookkeeping.
CREATE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------- users --
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL,
  password_hash text NOT NULL,
  role          text NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'admin')),
  created_at    timestamptz NOT NULL DEFAULT now()
);
-- Case-insensitive uniqueness: 'A@x.com' and 'a@x.com' are the same account.
CREATE UNIQUE INDEX users_email_lower_uq ON users (lower(email));

-- Refresh tokens are stored HASHED: a DB leak must not hand out live
-- sessions. Rotation: each refresh revokes the old row and inserts a new one.
CREATE TABLE refresh_tokens (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refresh_tokens_user_idx ON refresh_tokens (user_id);

-- -------------------------------------------------------------- catalog --
CREATE TABLE products (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  description text NOT NULL DEFAULT '',
  -- Flat garment image; also the input to the try-on conditioning pipeline.
  image_url   text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE product_variants (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id      uuid NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  sku             text NOT NULL UNIQUE,
  size            text NOT NULL,
  color           text NOT NULL,
  -- Money is integer paise, never floats: floating point cannot represent
  -- most decimal amounts exactly, and Razorpay's API is paise-denominated.
  price_paise     integer NOT NULL CHECK (price_paise > 0),
  currency        char(3) NOT NULL DEFAULT 'INR',
  -- stock_available = physical on-hand units; stock_reserved = the portion
  -- currently held by orders awaiting payment. Sellable = available - reserved.
  -- Reservation happens in the order-creation transaction (prevents
  -- overselling); the reservation is converted to a real decrement or
  -- released by queue-driven side effects after payment settles/fails.
  stock_available integer NOT NULL DEFAULT 0 CHECK (stock_available >= 0),
  stock_reserved  integer NOT NULL DEFAULT 0 CHECK (stock_reserved >= 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (stock_reserved <= stock_available)
);
CREATE INDEX product_variants_product_idx ON product_variants (product_id);

-- ----------------------------------------------------------------- cart --
CREATE TABLE carts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL UNIQUE REFERENCES users (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER carts_updated_at BEFORE UPDATE ON carts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE cart_items (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cart_id    uuid NOT NULL REFERENCES carts (id) ON DELETE CASCADE,
  variant_id uuid NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE,
  quantity   integer NOT NULL CHECK (quantity >= 1 AND quantity <= 10),
  UNIQUE (cart_id, variant_id)
);

-- --------------------------------------------------------------- orders --
CREATE TABLE orders (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL REFERENCES users (id),
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'payment_processing', 'payment_failed', 'paid',
    'processing', 'shipped', 'delivered', 'refunded', 'cancelled')),
  total_paise       integer NOT NULL CHECK (total_paise > 0),
  currency          char(3) NOT NULL DEFAULT 'INR',
  razorpay_order_id text UNIQUE,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_user_idx ON orders (user_id);
CREATE TRIGGER orders_updated_at BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Denormalized price/name snapshot: an order must show what was actually
-- bought at the price actually paid, even if the catalog changes later.
CREATE TABLE order_items (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id         uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  variant_id       uuid NOT NULL REFERENCES product_variants (id),
  quantity         integer NOT NULL CHECK (quantity >= 1),
  unit_price_paise integer NOT NULL CHECK (unit_price_paise > 0),
  product_name     text NOT NULL,
  variant_label    text NOT NULL
);
CREATE INDEX order_items_order_idx ON order_items (order_id);

-- Audit trail of every state transition, written by the state machine.
CREATE TABLE order_status_history (
  id          bigserial PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  from_status text,
  to_status   text NOT NULL,
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_status_history_order_idx ON order_status_history (order_id);

-- ---------------------------------------------------------- idempotency --
-- One row per client-generated idempotency key. The key is CLIENT-generated
-- because only the client knows whether a request is a genuine retry of an
-- earlier attempt (e.g. after a network timeout where the response was lost)
-- or a new purchase; a server-generated key would arrive only in the
-- response — too late to deduplicate the request that timed out.
-- Scoped per user so one user's key can never collide with (or probe)
-- another's.
CREATE TABLE idempotency_keys (
  user_id         uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  key             uuid NOT NULL,
  -- Hash of the request body: same key + different payload is a client bug
  -- and gets a 422 instead of silently returning an unrelated order.
  request_hash    text NOT NULL,
  response_status integer,
  response_body   jsonb,
  order_id        uuid REFERENCES orders (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

-- ------------------------------------------------------------- payments --
CREATE TABLE payments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id            uuid NOT NULL REFERENCES orders (id),
  -- Unique constraint doubles as payment-level dedup: the same Razorpay
  -- payment can never be recorded twice.
  razorpay_payment_id text NOT NULL UNIQUE,
  status              text NOT NULL CHECK (status IN ('captured', 'failed', 'refunded')),
  amount_paise        integer NOT NULL,
  method              text,
  error_code          text,
  error_description   text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER payments_updated_at BEFORE UPDATE ON payments
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Webhook dedup ledger. Razorpay retries webhooks on any non-2xx response;
-- the UNIQUE (provider, event_id) constraint is what makes reprocessing a
-- retried delivery impossible — INSERT ... ON CONFLICT DO NOTHING tells the
-- handler atomically whether this event was already handled.
CREATE TABLE webhook_events (
  id           bigserial PRIMARY KEY,
  provider     text NOT NULL DEFAULT 'razorpay',
  event_id     text NOT NULL,
  event_type   text NOT NULL,
  payload      jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (provider, event_id)
);

-- --------------------------------------------------------------- outbox --
-- Outbox pattern: events are INSERTed in the same transaction as the state
-- change they describe, then a separate publisher pushes them to BullMQ and
-- marks them published. This removes the dual-write problem: either the
-- commit contains both the state change and the event, or neither.
CREATE TABLE outbox_events (
  -- bigserial gives a stable publish order for the publisher's scan.
  id              bigserial PRIMARY KEY,
  event_type      text NOT NULL,
  aggregate_type  text NOT NULL,
  aggregate_id    uuid NOT NULL,
  payload         jsonb NOT NULL,
  -- Correlation id flows from the originating HTTP request through the
  -- queue into Service B so one request can be traced across both services.
  correlation_id  text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  published_at    timestamptz,
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now()
);
-- Partial index: the publisher only ever scans unpublished rows.
CREATE INDEX outbox_unpublished_idx ON outbox_events (next_attempt_at) WHERE published_at IS NULL;

-- Down Migration
DROP TABLE outbox_events;
DROP TABLE webhook_events;
DROP TABLE payments;
DROP TABLE idempotency_keys;
DROP TABLE order_status_history;
DROP TABLE order_items;
DROP TABLE orders;
DROP TABLE cart_items;
DROP TABLE carts;
DROP TABLE product_variants;
DROP TABLE products;
DROP TABLE refresh_tokens;
DROP TABLE users;
DROP FUNCTION set_updated_at();
