"""Prometheus metrics for the try-on worker.

The signals the spec calls out: job processing duration, external API
failure rate, and circuit breaker state (a gauge encoding 0=closed,
1=half_open, 2=open, plus a transition counter so state *changes* are
visible even between scrapes). HTTP metrics cover the small FastAPI
surface for completeness.
"""

import time
from collections.abc import Awaitable, Callable

from fastapi import Request, Response
from prometheus_client import Counter, Gauge, Histogram

JOB_DURATION = Histogram(
    "tryon_job_duration_seconds",
    "Try-on job processing time by outcome",
    ["outcome"],
    buckets=[0.5, 1, 2.5, 5, 10, 20, 40, 60, 120, 180],
)

EXTERNAL_CALLS = Counter(
    "external_api_calls_total",
    "Calls to external GenAI APIs by outcome",
    ["api", "outcome"],
)

BREAKER_STATE = Gauge(
    "circuit_breaker_state",
    "Circuit breaker state (0=closed, 1=half_open, 2=open)",
    ["breaker"],
)

BREAKER_TRANSITIONS = Counter(
    "circuit_breaker_transitions_total",
    "Circuit breaker state changes",
    ["breaker", "to_state"],
)

HTTP_DURATION = Histogram(
    "http_request_duration_seconds",
    "HTTP request latency",
    ["method", "route", "status_code"],
    buckets=[0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
)

_STATE_VALUES = {"closed": 0, "half_open": 1, "open": 2}


def record_breaker_state(name: str, state: str) -> None:
    """Circuit breaker on_state_change hook -> gauge + transition counter."""
    BREAKER_STATE.labels(breaker=name).set(_STATE_VALUES.get(state, -1))
    BREAKER_TRANSITIONS.labels(breaker=name, to_state=state).inc()


async def http_metrics_middleware(
    request: Request, call_next: Callable[[Request], Awaitable[Response]]
) -> Response:
    """FastAPI middleware observing request latency by route template."""
    started = time.monotonic()
    response = await call_next(request)
    route = request.scope.get("route")
    # Route template (e.g. /health), never the raw path — avoids label
    # cardinality explosions from arbitrary URLs.
    template = getattr(route, "path", "unmatched")
    HTTP_DURATION.labels(
        method=request.method, route=template, status_code=str(response.status_code)
    ).observe(time.monotonic() - started)
    return response
