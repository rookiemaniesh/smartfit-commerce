"""Job orchestration: what happens to a try-on job from pickup to terminal
state. The GenAI specifics live in pipeline.py; this module owns the
lifecycle — status transitions in the shared tryon_jobs table, retry
classification, and (on completion) the events other systems react to.
"""

import time

import structlog
from bullmq import UnrecoverableError
from bullmq.job import Job

from app.config import ConfigMissingError
from app.db import get_pool
from app.events import enqueue_dead_letter, enqueue_notification
from app.logging import get_logger
from app.metrics import JOB_DURATION
from app.schemas import assert_valid
from app.tryon.errors import TerminalJobError
from app.tryon.pipeline import generate

log = get_logger()


async def _set_status(
    job_id: str, status: str, *, error: str | None = None, result_url: str | None = None
) -> None:
    """Write a job's status (and optional error/result) to tryon_jobs."""
    pool = await get_pool()
    await pool.execute(
        """UPDATE tryon_jobs
           SET status = $2, error = $3, result_image_url = COALESCE($4, result_image_url),
               attempts = attempts + CASE WHEN $2 = 'processing' THEN 1 ELSE 0 END
           WHERE id = $1""",
        job_id,
        status,
        error,
        result_url,
    )


async def _notify_completion(payload: dict, *, template: str, data: dict) -> None:
    """Publish the completion notification (tryon_ready / tryon_failed).

    The jobId is derived from the try-on job id, so a redelivered/retried
    worker attempt cannot double-notify. Failure to enqueue is logged, not
    raised: the result is already durably in tryon_jobs, and failing the
    BullMQ job over a lost nicety would re-run a paid generation.
    """
    try:
        await enqueue_notification(
            {
                "template": template,
                "user_id": payload["user_id"],
                "correlation_id": payload["correlation_id"],
                "data": data,
            },
            f"tryon-{payload['job_id']}-{template}",
        )
    except Exception as exc:  # noqa: BLE001 - see docstring
        log.warning("failed to enqueue completion notification", error=str(exc))


async def _handle_terminal_failure(payload: dict, error: str) -> None:
    """Terminal failure bookkeeping: DB row, user notification, dead letter."""
    job_id = str(payload.get("job_id", ""))
    if job_id:
        await _set_status(job_id, "failed", error=error)
    if payload.get("user_id") and payload.get("correlation_id"):
        await _notify_completion(
            payload,
            template="tryon_failed",
            data={"tryon_job_id": job_id, "product_id": payload.get("product_id")},
        )
    try:
        await enqueue_dead_letter(
            {"queue": "tryon", "name": "tryon", "data": payload, "error": error}
        )
    except Exception as exc:  # noqa: BLE001 - parking is best-effort
        log.warning("failed to dead-letter job", error=str(exc))


def _is_final_attempt(job: Job) -> bool:
    """True when BullMQ will not retry this job again after a failure."""
    max_attempts = int(job.opts.get("attempts", 1) or 1)
    # attemptsMade (python bullmq keeps the JS camelCase field names) counts
    # prior attempts; the running one makes +1.
    return job.attemptsMade + 1 >= max_attempts


async def process_job(job: Job, _token: str | None = None) -> dict:
    """BullMQ processor entrypoint for the 'tryon' queue.

    Retry semantics: terminal errors (bad payload, missing config) raise
    UnrecoverableError so BullMQ skips its retry schedule; transient errors
    re-raise normally and BullMQ retries with the producer-configured
    exponential backoff. Either way, the LAST failure marks the shared
    tryon_jobs row failed so Service A's status polling always converges.
    """
    payload = job.data
    job_id = str(payload.get("job_id", ""))
    # contextvars (not just a bound logger): every log line emitted anywhere
    # in this task — conditioning, fal client, breaker — carries the ids, so
    # one grep on the correlation id yields the full cross-service story.
    structlog.contextvars.clear_contextvars()
    structlog.contextvars.bind_contextvars(
        job_id=job_id, correlation_id=str(payload.get("correlation_id", ""))
    )
    logger = log

    try:
        assert_valid("tryon-job", payload)
    except ValueError as exc:
        # Contract violation from a drifted producer: never retry.
        logger.error("invalid job payload", error=str(exc))
        if job_id:
            await _set_status(job_id, "failed", error="invalid job payload")
        raise UnrecoverableError(str(exc)) from exc

    logger.info("processing try-on job", attempt=job.attemptsMade + 1)
    await _set_status(job_id, "processing")
    started = time.monotonic()

    try:
        result = await generate(payload)
    except (TerminalJobError, ConfigMissingError) as exc:
        JOB_DURATION.labels(outcome="failed_terminal").observe(time.monotonic() - started)
        logger.error("try-on job failed terminally", error=str(exc))
        await _handle_terminal_failure(payload, str(exc))
        raise UnrecoverableError(str(exc)) from exc
    except Exception as exc:
        if _is_final_attempt(job):
            JOB_DURATION.labels(outcome="failed_exhausted").observe(time.monotonic() - started)
            logger.error("try-on job exhausted retries", error=str(exc))
            await _handle_terminal_failure(payload, str(exc))
        else:
            JOB_DURATION.labels(outcome="failed_retryable").observe(time.monotonic() - started)
            logger.warning("try-on attempt failed; will retry", error=str(exc))
        raise

    JOB_DURATION.labels(outcome="succeeded").observe(time.monotonic() - started)

    await _set_status(job_id, "succeeded", result_url=result["result_image_url"])
    await _notify_completion(
        payload,
        template="tryon_ready",
        data={
            "tryon_job_id": job_id,
            "product_id": payload.get("product_id"),
            "result_image_url": result["result_image_url"],
        },
    )
    logger.info("try-on job succeeded", latency_ms=result.get("latency_ms"))
    return {"result_image_url": result["result_image_url"]}
