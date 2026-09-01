"""The generation pipeline: conditioning -> model call -> result.

Orchestrates the two GenAI integrations: the VLM garment-description step
(conditioning.py, cached per garment) and the IDM-VTON call (falclient.py).
The processor owns job lifecycle around this; the circuit breaker wraps the
model call in the next layer of hardening.
"""

from app.db import get_pool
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
)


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
    result = await model_breaker.call(
        generate_tryon_image,
        payload["person_image_path"],
        payload["garment_image_url"],
        conditioning,
    )
    return {
        "result_image_url": result["image_url"],
        "conditioning": conditioning,
        "conditioning_source": source,
        "latency_ms": result["latency_ms"],
    }
