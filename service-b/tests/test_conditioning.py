"""Unit tests for the conditioning compiler (pure logic, no API calls)."""

from app.tryon.conditioning import FALLBACK_ATTRIBUTES, GarmentAttributes, build_conditioning


def test_maps_categories_to_idm_vton_vocabulary():
    """top/bottom/dress must map onto the model's expected category slots."""
    for ours, theirs in [("top", "upper_body"), ("bottom", "lower_body"), ("dress", "dresses")]:
        attrs = GarmentAttributes(
            category=ours,
            sleeve_length="short",
            fit="loose",
            color="white",
            fabric_texture="cotton",
            description="a shirt",
        )
        assert build_conditioning(attrs)["category"] == theirs


def test_prefers_vlm_description():
    """The VLM's natural-language sentence is the primary description."""
    attrs = GarmentAttributes(
        category="top",
        sleeve_length="short",
        fit="loose",
        color="white",
        fabric_texture="heavyweight cotton",
        description="a loose short-sleeved heavyweight white cotton t-shirt",
    )
    assert build_conditioning(attrs)["description"].startswith("a loose short-sleeved")


def test_fallback_attributes_produce_usable_conditioning():
    """With no VLM available the pipeline must still emit valid parameters."""
    conditioning = build_conditioning(FALLBACK_ATTRIBUTES)
    assert conditioning["category"] == "upper_body"
    assert conditioning["description"]  # non-empty
