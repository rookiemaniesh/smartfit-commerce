"""Circuit breaker for the external model call.

Hand-rolled (~80 lines) instead of pybreaker, deliberately: pybreaker is
thread/sync-oriented while this worker is asyncio end-to-end, and owning
the implementation gives free, exact hooks for Prometheus state-change
metrics — at this size the library would cost more adaptation code than it
saves. The algorithm is the textbook three-state machine:

  CLOSED   -> normal operation; consecutive failures are counted
  OPEN     -> after `failure_threshold` consecutive failures, calls are
              rejected instantly for `recovery_timeout` seconds — this is
              what stops a dying upstream being hammered by retries, and
              makes jobs fail in microseconds instead of burning the full
              timeout ladder while the API is down
  HALF_OPEN-> after the timeout, exactly one trial call is let through;
              success closes the breaker, failure reopens it

Only errors the caller marks as *infrastructure* failures (transient model
API errors) trip the breaker; terminal errors like a 4xx for a bad payload
are our bug, not the upstream's health, and don't count.
"""

import time
from collections.abc import Awaitable, Callable
from typing import Literal, TypeVar

from app.logging import get_logger

log = get_logger()

T = TypeVar("T")

State = Literal["closed", "open", "half_open"]


class CircuitOpenError(Exception):
    """Raised instantly while the breaker is open — retryable later."""


class CircuitBreaker:
    """Three-state async circuit breaker with pluggable state-change hook."""

    def __init__(
        self,
        name: str,
        failure_threshold: int = 5,
        recovery_timeout_s: float = 60.0,
        counts_as_failure: tuple[type[BaseException], ...] = (Exception,),
        clock: Callable[[], float] = time.monotonic,
        on_state_change: Callable[[str, State], None] | None = None,
    ) -> None:
        self.name = name
        self.failure_threshold = failure_threshold
        self.recovery_timeout_s = recovery_timeout_s
        self.counts_as_failure = counts_as_failure
        self._clock = clock
        self._on_state_change = on_state_change
        self.state: State = "closed"
        self._consecutive_failures = 0
        self._opened_at = 0.0

    def _transition(self, new_state: State) -> None:
        """Move to a new state, logging and notifying the metrics hook."""
        if new_state == self.state:
            return
        log.warning(
            "circuit breaker state change",
            breaker=self.name,
            from_state=self.state,
            to_state=new_state,
        )
        self.state = new_state
        if self._on_state_change:
            self._on_state_change(self.name, new_state)

    def _record_failure(self) -> None:
        """Count a tripping failure; open the circuit at the threshold."""
        self._consecutive_failures += 1
        if self.state == "half_open" or self._consecutive_failures >= self.failure_threshold:
            self._opened_at = self._clock()
            self._transition("open")

    def _record_success(self) -> None:
        """Any success fully closes the circuit and resets the count."""
        self._consecutive_failures = 0
        self._transition("closed")

    async def call(self, fn: Callable[..., Awaitable[T]], *args: object, **kwargs: object) -> T:
        """Run fn through the breaker."""
        if self.state == "open":
            if self._clock() - self._opened_at < self.recovery_timeout_s:
                raise CircuitOpenError(f"{self.name} circuit is open; not calling the upstream")
            # Timeout elapsed: allow one trial call.
            self._transition("half_open")
        try:
            result = await fn(*args, **kwargs)
        except self.counts_as_failure:
            self._record_failure()
            raise
        except BaseException:
            # Non-tripping error (terminal/our bug): don't punish upstream,
            # but a half-open trial that didn't prove health returns to open.
            if self.state == "half_open":
                self._opened_at = self._clock()
                self._transition("open")
            raise
        self._record_success()
        return result
