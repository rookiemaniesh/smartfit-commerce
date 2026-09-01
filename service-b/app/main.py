"""FastAPI application: health/metrics plus the queue worker's lifecycle.

The HTTP surface is deliberately tiny — Service B's real interface is the
queue. FastAPI is here for the /health endpoint Service A's degradation
gate probes, Prometheus scraping, and free OpenAPI docs.
"""

import asyncio
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from prometheus_client import make_asgi_app

from app.config import get_settings
from app.db import close_pool, get_pool
from app.events import close_queues
from app.logging import configure_logging, get_logger
from app.metrics import http_metrics_middleware
from app.worker import start_worker

log = get_logger()


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Start the queue worker with the API; drain it on shutdown.

    Graceful shutdown: worker.close() waits for in-flight jobs, so a
    SIGTERM during a generation lets it finish (uvicorn handles the signal
    and runs this context's exit).
    """
    configure_logging()
    worker = start_worker()
    app.state.worker = worker
    yield
    log.info("shutting down: draining worker")
    await worker.close()
    await close_queues()
    await close_pool()
    log.info("shutdown complete")


app = FastAPI(
    title="Try-On Worker (Service B)",
    description="GenAI virtual try-on worker: consumes jobs from the shared "
    "BullMQ queue, conditions them with VLM-extracted garment attributes, and "
    "calls fal.ai's IDM-VTON model behind a circuit breaker.",
    version="0.1.0",
    lifespan=lifespan,
)


app.middleware("http")(http_metrics_middleware)
# Prometheus scrape endpoint (default registry: jobs, external calls,
# breaker state, process metrics).
app.mount("/metrics", make_asgi_app())


@app.get("/health")
async def health() -> JSONResponse:
    """Readiness probe used by Service A's try-on degradation gate.

    Reports dependency reachability; returns 200 only when the worker can
    actually do useful work (DB reachable — the queue is checked by Service
    A itself before enqueueing).
    """
    try:
        pool = await get_pool()
        await asyncio.wait_for(pool.fetchval("SELECT 1"), timeout=2)
        db = "ok"
    except Exception:
        db = "down"
    healthy = db == "ok"
    # Non-200 when degraded: Service A's gate treats any non-ok response as
    # "worker unavailable" and fails try-on requests fast.
    return JSONResponse(
        status_code=200 if healthy else 503,
        content={"status": "ok" if healthy else "degraded", "postgres": db},
    )


def main() -> None:
    """Entrypoint for `python -m app.main` / the container CMD."""
    import uvicorn

    uvicorn.run("app.main:app", host="0.0.0.0", port=get_settings().port)


if __name__ == "__main__":
    main()
