# Try-On Commerce — E-Commerce Backend with GenAI Virtual Try-On

> **Status: under construction.** This README is a stub; the comprehensive
> version (architecture, design decisions, GenAI writeup) lands in the final
> polish phase. See `docs/` and per-service `.env.example` files meanwhile.

An e-commerce backend for a deliberately small garment catalog, built as two
services around a shared Redis/BullMQ queue:

- **`service-a/`** — Node.js + TypeScript transactional core: auth, catalog,
  cart, orders (explicit state machine), idempotent Razorpay payments,
  outbox-pattern event publishing, notifications, rate limiting.
- **`service-b/`** — Python + FastAPI GenAI worker: consumes try-on jobs,
  runs a garment-description conditioning pipeline (VLM), calls fal.ai's
  hosted IDM-VTON try-on model behind a circuit breaker, logs generation
  quality.
- **`shared/schemas/`** — JSON Schemas for cross-service payloads (job and
  event shapes) so the two codebases cannot silently drift.
- **`observability/`** — Prometheus + Grafana provisioning.
- **`ml/garment-classifier/`** — a small, honest, hand-trained garment
  classifier fine-tune (standalone; not part of the runtime stack).

## Quick start

```bash
docker compose up --build
```

Service A API: http://localhost:3000 (OpenAPI at `/docs`)
Service B API: http://localhost:8000 (OpenAPI at `/docs`)
Prometheus: http://localhost:9090 · Grafana: http://localhost:3001
