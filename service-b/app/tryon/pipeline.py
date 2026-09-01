"""The generation pipeline: conditioning -> model call -> result.

This stub is replaced by the real pipeline in the following commits
(garment conditioning via VLM, IDM-VTON via fal.ai behind a circuit
breaker). Kept as a seam so the worker/processor logic is complete and
testable independently of the GenAI integration.
"""

from app.tryon.errors import TerminalJobError


async def generate(payload: dict) -> dict:
    """Produce a try-on image for a validated job payload.

    Returns {"result_image_url": ..., "conditioning": ..., "latency_ms": ...}.
    """
    raise TerminalJobError("generation pipeline not yet implemented")
