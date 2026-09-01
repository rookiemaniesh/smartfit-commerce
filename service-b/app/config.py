"""Central, validated configuration for the try-on worker.

Mirrors Service A's philosophy: everything the service reads from the
environment is declared here once, and secrets are optional at boot — the
worker starts (and reports health) without keys, but jobs that need a
missing key fail fast with a clear, terminal error instead of retrying.
"""

from functools import lru_cache

from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    """Environment-backed settings; unset optionals stay None."""

    port: int = 8000
    database_url: str = "postgres://tryon:tryon@localhost:5432/tryon"
    redis_url: str = "redis://localhost:6379"
    log_level: str = "info"

    fal_key: str | None = None
    anthropic_api_key: str | None = None

    uploads_dir: str = "/data/uploads"
    # Where shared JSON schemas live; the default works in the Docker image
    # (/app/shared/schemas) and the repo checkout (../shared/schemas).
    schemas_dir: str | None = None


@lru_cache
def get_settings() -> Settings:
    """Parse settings once per process; cached so imports stay cheap."""
    return Settings()


class ConfigMissingError(RuntimeError):
    """A feature needs a config value this deployment doesn't have.

    Treated as TERMINAL by the job pipeline (no retries): a missing API key
    is a deployment state, not a transient fault.
    """


def require_configured(feature: str, **values: str | None) -> None:
    """Raise ConfigMissingError naming the missing keys, if any."""
    missing = [name for name, value in values.items() if not value]
    if missing:
        raise ConfigMissingError(
            f"{feature} is not configured on this deployment (missing: {', '.join(missing)})"
        )
