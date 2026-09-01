"""Structured JSON logging via structlog.

Every log line carries service name and, inside job processing, the
correlation_id that Service A generated at the HTTP edge and forwarded in
the queue payload — the thread that lets one user action be traced across
both services' logs.
"""

import logging
import sys

import structlog

from app.config import get_settings


def configure_logging() -> None:
    """Configure stdlib+structlog to emit one JSON object per line."""
    level = getattr(logging, get_settings().log_level.upper(), logging.INFO)
    logging.basicConfig(format="%(message)s", stream=sys.stdout, level=level)
    structlog.configure(
        processors=[
            structlog.contextvars.merge_contextvars,
            structlog.processors.add_log_level,
            structlog.processors.TimeStamper(fmt="iso"),
            structlog.processors.StackInfoRenderer(),
            structlog.processors.format_exc_info,
            structlog.processors.JSONRenderer(),
        ],
        wrapper_class=structlog.make_filtering_bound_logger(level),
        cache_logger_on_first_use=True,
    )


def get_logger(**initial: object) -> structlog.stdlib.BoundLogger:
    """Bound logger pre-tagged with the service name."""
    return structlog.get_logger(service="service-b", **initial)
