"""Garment description pipeline: VLM-extracted conditioning for the try-on
model.

WHY THIS STEP EXISTS: diffusion-based virtual try-on models (IDM-VTON
included) take the garment image *plus* text/category conditioning, and the
quality of that conditioning measurably affects output quality — a call
conditioned with "short-sleeved loose white cotton t-shirt, upper body"
produces cleaner garment transfer than one fed a bare image. Since we call
a hosted model we cannot retrain, conditioning input is the one quality
lever available to us. So before a garment goes to the try-on model, a
vision-language model extracts structured attributes (category, sleeve
length, fit, fabric) that we compile into the model's `description` and
`category` parameters.

COST CONTROL: attributes are cached per product in garment_attributes —
the garment image is immutable per product, so the paid VLM call happens
once per garment, not once per try-on (same reasoning as the product read
cache, but for a much more expensive call).
"""

import asyncio
from typing import Literal

import asyncpg
from anthropic import AsyncAnthropic
from pydantic import BaseModel

from app.config import get_settings, require_configured
from app.logging import get_logger
from app.metrics import EXTERNAL_CALLS

log = get_logger()

# Extraction quality matters more than latency here (one call per garment,
# ever), so this defaults to the most capable generally-priced model.
VLM_MODEL = "claude-opus-5"

_client: AsyncAnthropic | None = None


def _get_client() -> AsyncAnthropic:
    """Lazily build the Anthropic client (hard timeout, single SDK retry —
    BullMQ owns the outer retry schedule, so stacking retries would
    multiply worst-case latency)."""
    require_configured("Garment conditioning", anthropic_api_key=get_settings().anthropic_api_key)
    global _client
    if _client is None:
        _client = AsyncAnthropic(
            api_key=get_settings().anthropic_api_key, timeout=30.0, max_retries=1
        )
    return _client


class GarmentAttributes(BaseModel):
    """Structured attributes the VLM extracts from a garment photo.

    The fields map directly onto IDM-VTON's conditioning inputs: `category`
    selects the model's garment slot, the rest compile into its text
    description.
    """

    category: Literal["top", "bottom", "dress"]
    sleeve_length: Literal["sleeveless", "short", "long", "not_applicable"]
    fit: Literal["loose", "fitted", "regular"]
    color: str
    fabric_texture: str
    description: str  # one-sentence natural description of the garment


# Used when the VLM is unavailable (no API key, refusal, timeout after
# retries): generation proceeds with generic conditioning rather than
# failing the whole job — degraded output beats no output, and the
# generation log records that conditioning was absent.
FALLBACK_ATTRIBUTES = GarmentAttributes(
    category="top",
    sleeve_length="not_applicable",
    fit="regular",
    color="unknown",
    fabric_texture="unknown",
    description="a garment",
)

_EXTRACTION_PROMPT = (
    "Extract the garment's attributes from this product photo. Describe only "
    "the garment itself (not the background or any model wearing it). "
    "category: 'top' for anything worn on the upper body, 'bottom' for "
    "trousers/skirts, 'dress' for one-piece garments. description: one "
    "natural sentence a stylist would use, e.g. 'a loose short-sleeved "
    "heavyweight white cotton t-shirt'."
)


async def _extract_via_vlm(garment_image_url: str) -> GarmentAttributes:
    """One VLM vision call: garment image URL in, validated attributes out."""
    client = _get_client()
    response = await client.messages.parse(
        model=VLM_MODEL,
        max_tokens=16000,
        messages=[
            {
                "role": "user",
                "content": [
                    {"type": "image", "source": {"type": "url", "url": garment_image_url}},
                    {"type": "text", "text": _EXTRACTION_PROMPT},
                ],
            }
        ],
        output_format=GarmentAttributes,
    )
    return response.parsed_output


async def get_garment_attributes(
    pool: asyncpg.Pool, product_id: str, garment_image_url: str
) -> tuple[GarmentAttributes, str]:
    """Return (attributes, source) for a product, using the DB cache.

    source is 'cache' | 'vlm' | 'fallback' — recorded in the generation log
    so quality reviews can distinguish properly-conditioned outputs from
    degraded ones.
    """
    cached = await pool.fetchrow(
        "SELECT attributes FROM garment_attributes WHERE product_id = $1", product_id
    )
    if cached:
        return GarmentAttributes.model_validate_json(cached["attributes"]), "cache"

    try:
        attributes = await asyncio.wait_for(_extract_via_vlm(garment_image_url), timeout=45)
        EXTERNAL_CALLS.labels(api="anthropic_vlm", outcome="success").inc()
    except Exception as exc:
        EXTERNAL_CALLS.labels(api="anthropic_vlm", outcome="error").inc()
        # Conditioning is an enhancement, not a prerequisite: degrade to
        # generic conditioning instead of failing the paid try-on job.
        log.warning(
            "garment attribute extraction failed; using fallback conditioning",
            product_id=product_id,
            error=str(exc),
        )
        return FALLBACK_ATTRIBUTES, "fallback"

    # Cache for every future try-on of this garment. ON CONFLICT: another
    # worker may have extracted concurrently; last write wins harmlessly
    # (same image, near-identical attributes).
    await pool.execute(
        """INSERT INTO garment_attributes (product_id, attributes, model)
           VALUES ($1, $2, $3)
           ON CONFLICT (product_id)
           DO UPDATE SET attributes = EXCLUDED.attributes, model = EXCLUDED.model""",
        product_id,
        attributes.model_dump_json(),
        VLM_MODEL,
    )
    log.info("garment attributes extracted and cached", product_id=product_id)
    return attributes, "vlm"


def build_conditioning(attributes: GarmentAttributes) -> dict:
    """Compile attributes into IDM-VTON call parameters.

    Returns {'category': <model's garment slot>, 'description': <text>}.
    The mapping top/bottom/dress -> upper_body/lower_body/dresses follows
    IDM-VTON's expected category vocabulary.
    """
    category_map = {"top": "upper_body", "bottom": "lower_body", "dress": "dresses"}
    parts: list[str] = []
    if attributes.fit != "regular":
        parts.append(attributes.fit)
    if attributes.sleeve_length not in ("not_applicable",):
        parts.append(f"{attributes.sleeve_length}-sleeved")
    if attributes.color != "unknown":
        parts.append(attributes.color)
    if attributes.fabric_texture != "unknown":
        parts.append(attributes.fabric_texture)
    compiled = " ".join(parts)
    description = attributes.description or (compiled if compiled else "a garment")
    return {
        "category": category_map[attributes.category],
        "description": description,
    }
