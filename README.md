# Try-On Commerce — E-Commerce Backend with GenAI Virtual Try-On

A portfolio-grade e-commerce backend for a deliberately tiny garment catalog
(two products) with one standout feature: customers upload a photo of
themselves and get back a GenAI-generated image of themselves wearing the
garment, before buying. The catalog is small on purpose — the engineering
depth went into the things that are hard in production systems: idempotent
payments, queue-based async processing with the outbox pattern, an enforced
order state machine, rate limiting, circuit breakers, structured
observability, and a real (small, honest) hand-trained ML model.

## Architecture at a glance

```mermaid
flowchart LR
    subgraph client [Client]
        UI[Frontend / curl]
    end

    subgraph svcA [Service A — Node.js + TypeScript]
        API[HTTP API<br/>auth · catalog · cart · orders<br/>payments · try-on trigger]
        WKR[Worker process<br/>outbox publisher ·<br/>notification + side-effect consumers]
    end

    subgraph infra [Shared infrastructure]
        PG[(PostgreSQL<br/>single source of truth)]
        RD[(Redis<br/>BullMQ · rate limits · cache)]
    end

    subgraph svcB [Service B — Python + FastAPI]
        TW[Try-on worker<br/>VLM conditioning · circuit breaker]
    end

    RZP[Razorpay]
    FAL[fal.ai IDM-VTON]
    VLM[Claude vision API]
    SMTP[SMTP provider]

    UI --> API
    API --> PG
    API -- enqueue try-on job --> RD
    API <-- webhooks --> RZP
    WKR -- poll outbox --> PG
    WKR -- publish / consume --> RD
    WKR --> SMTP
    RD -- tryon queue --> TW
    TW --> PG
    TW --> VLM
    TW --> FAL
    TW -- completion notification --> RD
```

**The checkout flow:** cart → `POST /orders` with a client-generated
`Idempotency-Key` (order created + stock reserved + cart consumed, all in one
transaction) → `POST /orders/:id/pay` (Razorpay order created, local state →
`payment_processing`) → customer pays in Razorpay checkout → Razorpay webhook
(signature-verified, deduplicated) moves the order to `paid` **and writes an
`order.paid` event to the outbox in the same transaction** → the outbox
publisher pushes jobs to BullMQ → consumers convert the stock reservation
into a real decrement and email the confirmation.

**The try-on flow:** `POST /tryon` (multipart photo + product id, strict
per-user rate limit, degradation gate) → job row in `tryon_jobs` + BullMQ job
→ Service B consumes → VLM extracts structured garment attributes (cached
per garment) → IDM-VTON call on fal.ai through a circuit breaker with hard
timeouts → result URL written back to `tryon_jobs` (which Service A polls via
`GET /tryon/:id`) → completion event → "your try-on is ready" email.

## Why it's architected this way

**Two services, two languages.** The transactional core (money, inventory,
auth) is Node/TypeScript: a mature ecosystem for HTTP APIs, first-class
BullMQ support, and types across the domain model. The GenAI worker is
Python: the ML ecosystem (SDKs, image handling, and the classifier
fine-tune) lives there. They never call each other synchronously in the
request path — the only contracts between them are the Redis queue and the
shared Postgres, with payload shapes pinned by JSON Schemas in
`shared/schemas/` that **both** sides validate (Ajv in TS, `jsonschema` in
Python), so the codebases cannot drift apart silently.

**The queue exists so the request path never waits on GenAI.** A diffusion
model call takes 15–60 seconds and fails routinely. Calling it from an HTTP
handler would pin connections, cascade timeouts, and couple store uptime to
a third-party GPU queue. Instead try-on is enqueued (BullMQ on Redis) and
the client polls a job row. Order side effects (inventory settlement,
emails) are also queue-driven so checkout returns in milliseconds.

**The outbox pattern removes the dual-write problem.** When a webhook marks
an order paid, two things must happen: the DB state change and the "order
paid" event that drives email + inventory. Writing to the DB and publishing
to Redis are two systems — either one can fail after the other succeeded,
leaving a paid order nobody acts on (or an email for an unpaid order). So
events are INSERTed into an `outbox_events` table *in the same transaction*
as the state change; a separate publisher claims committed rows (`FOR UPDATE
SKIP LOCKED`, replica-safe) and pushes them to BullMQ. Delivery is
at-least-once by construction, which is fine because **every consumer is
idempotent** — the `applied_side_effects` ledger is written in the same
transaction as the stock math, so a redelivered job skips instead of
double-decrementing. Exactly-once *delivery* is a myth; exactly-once
*processing* via idempotent consumers is the achievable contract.

**Idempotency keys are client-generated** because only the client knows a
request is a retry. The dangerous case: checkout times out after the server
processed it. The response (and any server-generated key in it) is lost; the
only party who knows "I already sent this" is the client. The client mints a
UUID per checkout attempt, the server claims it with `INSERT .. ON CONFLICT`
*before* doing work (success consumes the cart, so a late retry must replay
the stored result, not see an empty cart), and replays the original response
on duplicates. Same key + different body → 422; original still in flight →
409.

**Stock is reserved at order creation, settled by the queue.** Reserving
inside the creation transaction (under ordered `FOR UPDATE` row locks)
prevents overselling in the window between checkout and payment; the
queue-driven side effect later converts the reservation to a real decrement
(paid) or releases it (cancelled). A payment failure keeps the reservation
— the customer may retry — and only cancellation frees it.

## Running it locally

```bash
git clone <repo> && cd e-commerce
cp service-a/.env.example service-a/.env   # then edit (see below)
cp service-b/.env.example service-b/.env
docker compose up --build
```

That brings up Postgres, Redis, Service A (API on :3000 + worker),
Service B (:8000), Prometheus (:9090) and Grafana (:3001, admin/admin).
Migrations run automatically before the API starts. Seed the demo catalog
and admin account once:

```bash
docker compose exec service-a node dist/seed.js
```

The stack boots **without any secrets** — features needing a missing key
fail per-request with a clear `503 CONFIG_MISSING` instead of crashing.
To go fully live, set in `service-a/.env`:

| Variable | Purpose |
|---|---|
| `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` | `openssl rand -hex 32` each — required for auth |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` / `RAZORPAY_WEBHOOK_SECRET` | Razorpay test-mode dashboard |
| `SMTP_HOST` / `SMTP_USER` / `SMTP_PASS` / `EMAIL_FROM` | any SMTP provider (Resend, Mailtrap, SES…) |

and in `service-b/.env`:

| Variable | Purpose |
|---|---|
| `FAL_KEY` | fal.ai key for IDM-VTON + storage |
| `ANTHROPIC_API_KEY` | Claude vision call for garment conditioning |

Razorpay webhooks need a public URL in dev — `ngrok http 3000` and point the
dashboard webhook at `<url>/webhooks/razorpay` with events
`payment.captured`, `payment.failed`, `refund.processed`.

## API documentation

- **Service A:** interactive Swagger UI at `http://localhost:3000/docs`
  (spec: `service-a/openapi.yaml`). Highlights: `POST /orders` documents the
  full idempotency contract; `POST /tryon` documents the 5/hour per-user
  limit and degradation behaviour.
- **Service B:** FastAPI's generated docs at `http://localhost:8000/docs`
  (its real interface is the queue; HTTP is health + metrics).

## Observability

Structured JSON logs (pino / structlog) carry a correlation id from the HTTP
edge through the outbox into Service B — grep one id, see the whole story.
Prometheus scrapes all three processes; the provisioned Grafana dashboard
("Try-On Commerce Overview") shows request rate, 5xx fraction, p95 latency,
queue depth + outbox lag, job durations, and circuit-breaker state next to
external-API error rates.

## Testing

```bash
cd service-a && npm test                 # unit: state machine, signatures
npm run test:integration                 # needs local Postgres+Redis
cd service-b && .venv/bin/pytest         # breaker, conditioning, contracts
```

The tests to read first, because they prove the claims above:
`orderIdempotency.test.ts` (concurrent duplicate checkouts produce one
order), `webhookIdempotency.test.ts` (double-delivered captures apply once;
late captures walk legal state edges), `checkoutFlow.test.ts` (cart →
webhook → outbox → settled stock → queued email, end to end), and
`test_breaker.py`.

## Key design decisions & tradeoffs

- **BullMQ over RabbitMQ/Kafka** — Redis is already in the stack (rate
  limits, cache), BullMQ gives retries/backoff/scheduled jobs out of the
  box, and it has an official Python consumer, which makes the cross-language
  bridge trivial. Kafka buys replayable history and partitioned ordering we
  don't need at this scale, at a heavy ops cost.
- **1–2 products, not a catalog** — catalog breadth is CRUD; the interview
  story is payments, queues, and resilience. The read path is still built
  properly (cached, invalidated, outage-tolerant).
- **Client-generated idempotency keys** — see above; the server cannot
  deduplicate a retry it can't recognise.
- **Result write-back via the shared DB, not a callback endpoint** — the DB
  is already the shared source of truth Service A polls; a callback would
  add a service-to-service auth surface and a second failure mode for one
  status field. Tradeoff: schema coupling, mitigated by a single migration
  authority (Service A owns all migrations, including Service B's tables).
- **Hand-rolled HTTP clients for Razorpay and fal.ai** — both integrations
  need two or three endpoints; the SDKs don't surface hard timeouts cleanly,
  and "no unbounded waits on external calls" was a requirement. Fewer deps,
  explicit error classification (terminal vs transient) where it matters.
- **Hand-rolled circuit breaker over pybreaker** — the worker is asyncio
  end-to-end (pybreaker is thread/sync-oriented) and owning ~80 lines gives
  exact Prometheus hooks. A library would cost more adaptation than it saves.
- **fal.ai over self-hosting the diffusion model** — IDM-VTON needs a GPU,
  weights, and serving infra; a hosted queue API turns that into an HTTP
  call with a per-image price. The engineering effort moved to what we *can*
  control: conditioning quality, retries, the breaker, and cost limits (the
  5/hour per-user limiter exists because each call costs real money).
- **A hand-trained classifier alongside an API VLM, not one or the other** —
  they answer different needs. The VLM produces rich, free-form-but-schema'd
  conditioning (fabric texture, natural description) that a 10-class
  classifier can't. The classifier is free and local — the design intent is
  as a cheap pre-filter (is this even a garment?) before spending a paid VLM
  call, and as proof of being able to *train* a model, not just call one.
- **Refunds are webhook-confirmed** — the admin endpoint only *asks*
  Razorpay for the refund; the order transitions when `refund.processed`
  arrives. The gateway, not our optimism, is the source of truth for money.

## GenAI depth

### Garment conditioning (why not just send the image?)

Diffusion try-on models accept conditioning beyond the raw garment image —
IDM-VTON takes a `category` (upper_body/lower_body/dresses) and a text
`description` — and conditioning quality measurably affects output quality:
"a loose short-sleeved heavyweight white cotton t-shirt" produces cleaner
garment transfer than an unlabelled image. Since the hosted model can't be
retrained, conditioning is the only quality lever available. So Service B
runs each garment image through a Claude vision call that extracts
structured attributes (category, sleeve length, fit, color, fabric texture,
one natural sentence) validated against a Pydantic schema, compiles them
into the model call, and **caches them per product** — the garment image is
immutable, so the paid VLM call happens once per garment, ever. If the VLM
is unavailable the pipeline degrades to generic conditioning rather than
failing the job, and the generation log records which it was.

### Generation quality logging (the seed of an eval process)

Every model attempt — success or failure — writes a `generation_logs` row:
job, conditioning used (and whether it came from the VLM, the cache, or the
fallback), output URL, latency, error, and a manual 1–5 `quality_flag`
column filled in while testing. That's deliberately modest: the point is a
structured, queryable place where generation quality accumulates. A fuller
version would add a VLM judge scoring outputs automatically, A/B comparison
across conditioning variants (the `source` field already enables
fallback-vs-VLM comparisons), and periodic eval sets per garment.

### The classifier fine-tune (hand-trained, small, honest)

See [`ml/garment-classifier/README.md`](ml/garment-classifier/README.md)
for the full writeup: dataset, architecture, hyperparameters, curves, final
held-out metrics, and what more time/data/compute would change. Headline:
an ImageNet-pretrained ResNet-18 with only `layer4`+head fine-tuned on
12,000 Fashion-MNIST images reaches **88.2% accuracy / 0.883 macro F1** on the
official 10,000-image test split, trained in a few minutes on CPU.

## What would change at real production scale

- **Images to object storage + CDN.** Person photos live on a shared Docker
  volume and travel to fal as base64 data URIs; results are fal-hosted URLs.
  At scale: S3/GCS with presigned uploads, a CDN in front, and lifecycle
  policies (user photos are sensitive — short retention, encryption).
- **Kafka (or managed equivalent) past BullMQ's ceiling** — replayable,
  partitioned event history once multiple teams consume order events; the
  outbox pattern transfers unchanged.
- **Postgres read replicas + PgBouncer**; the catalog cache already exists,
  but order reads would move to replicas.
- **A reservation TTL sweeper** — abandoned pending orders currently hold
  stock until cancelled; production needs expiry (documented, not built).
- **Key rotation & secret management** (Vault/SSM instead of env files),
  webhook mTLS/allowlisting, and per-user JWT revocation lists.
- **Horizontal workers** — the outbox publisher is already `SKIP LOCKED`
  replica-safe and consumers are idempotent, so scaling is configuration,
  not redesign.
- **Real eval automation** for generation quality (VLM judge + human
  sampling), and observability backends (Loki/Tempo) instead of container
  stdout.

## Demo assets

A genuine try-on screenshot requires live fal.ai/Anthropic keys, which this
repo deliberately ships without — once keys are configured, generated
results land as URLs in `tryon_jobs.result_image_url` (and in the
"your try-on is ready" email); drop captures into `docs/` from there.

## Repository layout

```
service-a/          Node/TS core: API + worker (outbox publisher, consumers)
service-b/          Python GenAI worker: queue consumer, conditioning, breaker
shared/schemas/     JSON Schema contracts both services validate against
observability/      Prometheus + provisioned Grafana dashboard
ml/garment-classifier/  standalone fine-tune: script, metrics, plots, writeup
docs/               screenshots / assets
```
