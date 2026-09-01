"""Cross-service payload validation.

Loads the JSON Schemas from shared/schemas — the same files Service A
validates with Ajv — so the Python and TypeScript sides share one contract
and cannot drift apart silently.
"""

import json
from pathlib import Path

from jsonschema import Draft202012Validator

from app.config import get_settings


def _schemas_dir() -> Path:
    """Locate shared/schemas in both layouts (Docker image and checkout)."""
    settings = get_settings()
    candidates = [
        Path(settings.schemas_dir) if settings.schemas_dir else None,
        Path.cwd() / "shared" / "schemas",
        Path.cwd().parent / "shared" / "schemas",
    ]
    for candidate in candidates:
        if candidate and (candidate / "tryon-job.schema.json").exists():
            return candidate
    raise RuntimeError(f"shared schemas not found; looked in: {[str(c) for c in candidates if c]}")


def _load(name: str) -> Draft202012Validator:
    """Compile one schema file into a validator."""
    with open(_schemas_dir() / name, encoding="utf-8") as fh:
        return Draft202012Validator(json.load(fh))


_validators: dict[str, Draft202012Validator] = {}


def assert_valid(schema: str, payload: object) -> None:
    """Assert a payload matches its cross-service schema.

    Called on consume (jobs from Service A) and on produce (notification
    events back to the shared queue). Raises ValueError listing every
    violation, which the pipeline treats as terminal — a malformed payload
    will not become valid by retrying.
    """
    if schema not in _validators:
        _validators[schema] = _load(f"{schema}.schema.json")
    errors = sorted(_validators[schema].iter_errors(payload), key=lambda e: list(e.path))
    if errors:
        detail = "; ".join(f"{'/'.join(map(str, e.path)) or '<root>'}: {e.message}" for e in errors)
        raise ValueError(f"payload failed {schema} schema: {detail}")
