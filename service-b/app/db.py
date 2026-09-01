"""asyncpg pool shared across the worker and the API.

Raw SQL, no ORM — matching Service A's style: the queries here are few and
the explicitness is the point in a portfolio codebase.
"""

import asyncpg

from app.config import get_settings

_pool: asyncpg.Pool | None = None


async def get_pool() -> asyncpg.Pool:
    """Create the pool lazily on first use; reuse afterwards."""
    global _pool
    if _pool is None:
        _pool = await asyncpg.create_pool(
            dsn=get_settings().database_url,
            min_size=1,
            max_size=5,
            # Fail fast when Postgres is unreachable instead of hanging jobs.
            timeout=5,
        )
    return _pool


async def close_pool() -> None:
    """Close the pool on shutdown."""
    global _pool
    if _pool is not None:
        await _pool.close()
        _pool = None
