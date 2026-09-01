"""Outbound events: notification requests and dead-letter parking.

Service B publishes onto the same BullMQ queues Service A consumes, with
payloads validated against the shared schemas — the Python side cannot
drift from the TS consumer without failing loudly here first.
"""

from bullmq import Queue

from app.config import get_settings
from app.logging import get_logger
from app.schemas import assert_valid

log = get_logger()

# Match Service A's producer defaults so notification delivery gets the
# same retry/backoff treatment regardless of which service enqueued it.
_JOB_OPTS = {"attempts": 5, "backoff": {"type": "exponential", "delay": 5000}}

_notifications: Queue | None = None
_dead_letter: Queue | None = None


def _queue(name: str) -> Queue:
    """Create a queue handle lazily against the shared Redis."""
    return Queue(name, {"connection": get_settings().redis_url})


async def enqueue_notification(payload: dict, job_id: str) -> None:
    """Enqueue a schema-validated notification; jobId dedups redeliveries."""
    global _notifications
    assert_valid("notification", payload)
    if _notifications is None:
        _notifications = _queue("notifications")
    await _notifications.add("notify", payload, {**_JOB_OPTS, "jobId": job_id})


async def enqueue_dead_letter(entry: dict) -> None:
    """Park a terminally-failed job in the aggregated dead-letter queue."""
    global _dead_letter
    if _dead_letter is None:
        _dead_letter = _queue("dead-letter")
    await _dead_letter.add("dead", entry, {})


async def close_queues() -> None:
    """Close queue handles on shutdown."""
    global _notifications, _dead_letter
    for queue in (_notifications, _dead_letter):
        if queue is not None:
            await queue.close()
    _notifications = None
    _dead_letter = None
