"""BullMQ consumption: the Python side of the shared Redis queue.

Uses the official python `bullmq` package so Service A's producer options
(attempts, exponential backoff, job ids) work unchanged. Concurrency stays
low (2): each job holds a paid external API call, so parallelism is a cost
dial, not a throughput dial.
"""

from bullmq import Worker

from app.config import get_settings
from app.logging import get_logger
from app.tryon.processor import process_job

log = get_logger()

QUEUE_NAME = "tryon"


def start_worker() -> Worker:
    """Start consuming the tryon queue; returns the Worker for shutdown."""
    worker = Worker(
        QUEUE_NAME,
        process_job,
        {
            "connection": get_settings().redis_url,
            "concurrency": 2,
        },
    )
    log.info("tryon worker started", queue=QUEUE_NAME)
    return worker
