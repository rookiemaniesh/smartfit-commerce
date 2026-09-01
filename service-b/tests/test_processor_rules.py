"""Unit tests for processor retry rules and cross-service schema validation."""

import pytest

from app.schemas import assert_valid
from app.tryon.processor import _is_final_attempt


class FakeJob:
    """Minimal stand-in for a bullmq Job (camelCase like the real one)."""

    def __init__(self, attempts_made: int, attempts: int) -> None:
        self.attemptsMade = attempts_made  # noqa: N815 - mirrors bullmq
        self.opts = {"attempts": attempts}


def test_final_attempt_detection():
    """The 5th attempt of 5 is final; earlier ones are not."""
    assert _is_final_attempt(FakeJob(4, 5)) is True
    assert _is_final_attempt(FakeJob(3, 5)) is False
    assert _is_final_attempt(FakeJob(0, 1)) is True


VALID_JOB = {
    "job_id": "11111111-1111-4111-8111-111111111111",
    "user_id": "11111111-1111-4111-8111-111111111111",
    "product_id": "11111111-1111-4111-8111-111111111111",
    "person_image_path": "/data/uploads/x.jpg",
    "garment_image_url": "https://example.com/g.jpg",
    "correlation_id": "abc",
}


def test_valid_job_payload_passes_shared_schema():
    assert_valid("tryon-job", VALID_JOB)


def test_missing_field_fails_shared_schema():
    broken = {k: v for k, v in VALID_JOB.items() if k != "garment_image_url"}
    with pytest.raises(ValueError, match="garment_image_url"):
        assert_valid("tryon-job", broken)


def test_extra_field_fails_shared_schema():
    """additionalProperties: false — a drifted producer fails loudly."""
    with pytest.raises(ValueError):
        assert_valid("tryon-job", {**VALID_JOB, "sneaky_new_field": 1})
