-- Up Migration

-- Try-on tables. These live in the SHARED Postgres and are written by
-- Service B (the Python worker) and read by Service A (status polling).
-- Migrations for them still live here: one migration authority avoids two
-- services racing to alter one database. Chosen over an HTTP callback from
-- B to A because the DB is already the shared source of truth, gives us
-- transactional writes with the generation log, and avoids standing up an
-- authenticated service-to-service API for a single status field.

CREATE TABLE tryon_jobs (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  product_id        uuid NOT NULL REFERENCES products (id),
  -- Path on the shared uploads volume where Service A stored the person photo.
  person_image_path text NOT NULL,
  status            text NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'processing', 'succeeded', 'failed')),
  result_image_url  text,
  error             text,
  correlation_id    text NOT NULL,
  attempts          integer NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tryon_jobs_user_idx ON tryon_jobs (user_id, created_at DESC);
CREATE TRIGGER tryon_jobs_updated_at BEFORE UPDATE ON tryon_jobs
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- VLM-extracted garment attributes, cached per product. The VLM call costs
-- money and the garment image is immutable per product, so the attributes
-- are computed once and reused for every try-on of that garment.
CREATE TABLE garment_attributes (
  product_id uuid PRIMARY KEY REFERENCES products (id) ON DELETE CASCADE,
  attributes jsonb NOT NULL,
  -- Which model produced the attributes, for later comparisons/invalidations.
  model      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER garment_attributes_updated_at BEFORE UPDATE ON garment_attributes
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Generation quality log (section 3.10): one row per model call, success or
-- failure, with the conditioning used. quality_flag starts as a manual 1-5
-- rating filled in while testing — the lightweight seed of an eval process.
CREATE TABLE generation_logs (
  id               bigserial PRIMARY KEY,
  tryon_job_id     uuid NOT NULL REFERENCES tryon_jobs (id) ON DELETE CASCADE,
  product_id       uuid NOT NULL REFERENCES products (id),
  conditioning     jsonb,
  output_image_url text,
  latency_ms       integer NOT NULL,
  success          boolean NOT NULL,
  error            text,
  quality_flag     smallint CHECK (quality_flag BETWEEN 1 AND 5),
  notes            text,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX generation_logs_job_idx ON generation_logs (tryon_job_id);

-- Down Migration
DROP TABLE generation_logs;
DROP TABLE garment_attributes;
DROP TABLE tryon_jobs;
