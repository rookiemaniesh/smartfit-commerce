"""fal.ai IDM-VTON client — hand-rolled httpx against fal's queue API.

Hand-rolled rather than the fal SDK for the same reason Service A talks to
Razorpay with fetch: explicit, non-negotiable timeouts on every network
hop (submit, poll, fetch) and full control over error classification —
"no unbounded waits on external calls" is a hard requirement, and the
external model API WILL fail sometimes.

Flow: submit to the queue endpoint -> poll status -> fetch result. The
person image comes off the shared uploads volume and is sent as a base64
data URI (fal accepts data URIs anywhere it accepts image URLs); uploads
are capped at 8MB by Service A so the request stays comfortably within
limits. At production scale this would be a presigned-storage URL instead
— documented in the README.
"""

import asyncio
import base64
import time
from pathlib import Path

import httpx

from app.config import get_settings, require_configured
from app.logging import get_logger
from app.metrics import EXTERNAL_CALLS
from app.tryon.errors import TerminalJobError

log = get_logger()

MODEL_ENDPOINT = "https://queue.fal.run/fal-ai/idm-vton"

SUBMIT_TIMEOUT_S = 30
POLL_INTERVAL_S = 2
POLL_TIMEOUT_S = 10
RESULT_TIMEOUT_S = 30
# Overall deadline for one generation attempt. IDM-VTON typically takes
# 15-40s; past 3 minutes the attempt is dead and BullMQ's backoff owns the
# retry.
OVERALL_DEADLINE_S = 180

_MEDIA_TYPES = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
}


class ModelCallError(Exception):
    """Transient model-API failure (5xx, timeout, queue trouble) — retryable."""


def _person_image_data_uri(person_image_path: str) -> str:
    """Read the uploaded person photo and encode it as a data URI."""
    path = Path(person_image_path)
    if not path.exists():
        # The upload volume lost the file (or the path is wrong): retrying
        # cannot conjure it back.
        raise TerminalJobError(f"person image not found at {person_image_path}")
    media_type = _MEDIA_TYPES.get(path.suffix.lower(), "image/jpeg")
    encoded = base64.standard_b64encode(path.read_bytes()).decode("ascii")
    return f"data:{media_type};base64,{encoded}"


def _classify_http_error(status: int, detail: str) -> Exception:
    """4xx means our request is wrong (terminal); everything else retryable."""
    if 400 <= status < 500 and status != 429:
        return TerminalJobError(f"model API rejected the request ({status}): {detail}")
    return ModelCallError(f"model API error ({status}): {detail}")


async def generate_tryon_image(
    person_image_path: str, garment_image_url: str, conditioning: dict
) -> dict:
    """Run one IDM-VTON generation; returns {'image_url': ..., 'latency_ms': ...}.

    Raises ModelCallError for transient failures and TerminalJobError for
    unretryable ones — the processor and circuit breaker key off that split.
    """
    try:
        return await _generate(person_image_path, garment_image_url, conditioning)
    except Exception:
        EXTERNAL_CALLS.labels(api="fal_idm_vton", outcome="error").inc()
        raise


async def _generate(person_image_path: str, garment_image_url: str, conditioning: dict) -> dict:
    """The actual submit -> poll -> fetch flow (see generate_tryon_image)."""
    settings = get_settings()
    require_configured("Try-on generation", fal_key=settings.fal_key)
    headers = {"Authorization": f"Key {settings.fal_key}"}
    payload = {
        "human_image_url": _person_image_data_uri(person_image_path),
        "garment_image_url": garment_image_url,
        # The conditioning compiled from VLM-extracted attributes (3.8):
        # the model's garment slot + a text description of the garment.
        "category": conditioning["category"],
        "description": conditioning["description"],
    }
    started = time.monotonic()

    async with httpx.AsyncClient(headers=headers) as client:
        try:
            submit = await client.post(MODEL_ENDPOINT, json=payload, timeout=SUBMIT_TIMEOUT_S)
        except httpx.HTTPError as exc:
            raise ModelCallError(f"could not reach model API: {exc}") from exc
        if submit.status_code >= 400:
            raise _classify_http_error(submit.status_code, submit.text[:300])
        submitted = submit.json()
        status_url = submitted["status_url"]
        response_url = submitted["response_url"]

        # Poll the queue until completion or the overall deadline.
        while True:
            if time.monotonic() - started > OVERALL_DEADLINE_S:
                raise ModelCallError(f"generation exceeded {OVERALL_DEADLINE_S}s deadline")
            await asyncio.sleep(POLL_INTERVAL_S)
            try:
                status = await client.get(status_url, timeout=POLL_TIMEOUT_S)
            except httpx.HTTPError as exc:
                raise ModelCallError(f"status poll failed: {exc}") from exc
            if status.status_code >= 400:
                raise _classify_http_error(status.status_code, status.text[:300])
            state = status.json().get("status")
            if state == "COMPLETED":
                break
            if state not in ("IN_QUEUE", "IN_PROGRESS"):
                raise ModelCallError(f"unexpected queue status: {state}")

        try:
            result = await client.get(response_url, timeout=RESULT_TIMEOUT_S)
        except httpx.HTTPError as exc:
            raise ModelCallError(f"result fetch failed: {exc}") from exc
        if result.status_code >= 400:
            raise _classify_http_error(result.status_code, result.text[:300])
        body = result.json()

    # IDM-VTON returns {"image": {"url": ...}}; tolerate the {"images": [...]}
    # shape some fal models use so a schema tweak doesn't break us.
    image = body.get("image") or (body.get("images") or [{}])[0]
    image_url = image.get("url")
    if not image_url:
        raise ModelCallError(f"model returned no image url: {str(body)[:300]}")
    latency_ms = int((time.monotonic() - started) * 1000)
    EXTERNAL_CALLS.labels(api="fal_idm_vton", outcome="success").inc()
    log.info("try-on generation completed", latency_ms=latency_ms)
    return {"image_url": image_url, "latency_ms": latency_ms}
