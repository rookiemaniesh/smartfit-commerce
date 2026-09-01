"""The generation pipeline: conditioning -> model call -> result.

Orchestrates the two GenAI integrations: the VLM garment-description step
(conditioning.py, cached per garment) and the IDM-VTON call (falclient.py)
behind the circuit breaker — and records every model attempt, success or
failure, in generation_logs (spec 3.10): conditioning used, output, latency
and an initially-manual quality flag. That table is the lightweight seed of
an eval process — a structured place to query generation quality over time.
"""

import json
import time

from app.db import get_pool
from app.metrics import BREAKER_STATE, record_breaker_state
from app.tryon.breaker import CircuitBreaker
from app.tryon.conditioning import build_conditioning, get_garment_attributes
from app.tryon.falclient import ModelCallError, generate_tryon_image

# One breaker per process guards the model API. Only transient model errors
# trip it; CircuitOpenError itself is transient (BullMQ retries after
# backoff, by which time the breaker may have recovered).
model_breaker = CircuitBreaker(
    "fal_idm_vton",
    failure_threshold=5,
    recovery_timeout_s=60,
    counts_as_failure=(ModelCallError,),
    on_state_change=record_breaker_state,
)
# Publish the initial state so the gauge exists from first scrape (labelled
# metrics are otherwise invisible until the first transition).
BREAKER_STATE.labels(breaker=model_breaker.name).set(0)


async def generate(payload: dict) -> dict:
    """Produce a try-on image for a validated job payload.

    Returns {"result_image_url", "conditioning", "conditioning_source",
    "latency_ms"} — everything the write-back layer needs for the result
    row and the generation-quality log.
    """
    pool = await get_pool()
    attributes, source = await get_garment_attributes(
        pool, payload["product_id"], payload["garment_image_url"]
    )
    conditioning = build_conditioning(attributes)
    logged_conditioning = {**conditioning, "source": source}
    started = time.monotonic()
    try:
        result = await model_breaker.call(
            generate_tryon_image,
            payload["person_image_path"],
            payload["garment_image_url"],
            conditioning,
        )
    except Exception as exc:
        await _log_generation(
            payload,
            conditioning=logged_conditioning,
            output_url=None,
            latency_ms=int((time.monotonic() - started) * 1000),
            success=False,
            error=str(exc)[:500],
        )
        raise
    await _log_generation(
        payload,
        conditioning=logged_conditioning,
        output_url=result["image_url"],
        latency_ms=result["latency_ms"],
        success=True,
        error=None,
    )
    return {
        "result_image_url": result["image_url"],
        "conditioning": conditioning,
        "conditioning_source": source,
        "latency_ms": result["latency_ms"],
    }


async def _log_generation(
    payload: dict,
    *,
    conditioning: dict,
    output_url: str | None,
    latency_ms: int,
    success: bool,
    error: str | None,
) -> None:
    """Insert one generation_logs row; never lets logging break the job."""
    try:
        pool = await get_pool()
        await pool.execute(
            """INSERT INTO generation_logs
               (tryon_job_id, product_id, conditioning, output_image_url, latency_ms, success, error)
               VALUES ($1, $2, $3, $4, $5, $6, $7)""",
            payload["job_id"],
            payload["product_id"],
            json.dumps(conditioning),
            output_url,
            latency_ms,
            success,
            error,
        )
    except Exception as exc:  # noqa: BLE001 - observability must not fail work
        from app.logging import get_logger

        get_logger().warning("failed to write generation log", error=str(exc))
