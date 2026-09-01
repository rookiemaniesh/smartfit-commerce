"""Unit tests for the circuit breaker (fake clock, fake upstream)."""

import pytest

from app.tryon.breaker import CircuitBreaker, CircuitOpenError


class Transient(Exception):
    """Stands in for a transient model-API failure."""


class Terminal(Exception):
    """Stands in for a terminal (non-tripping) error."""


class FakeClock:
    """Manually advanced monotonic clock."""

    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


def make_breaker(clock: FakeClock, threshold: int = 3) -> CircuitBreaker:
    """Breaker under test: trips on Transient only."""
    return CircuitBreaker(
        "test",
        failure_threshold=threshold,
        recovery_timeout_s=60,
        counts_as_failure=(Transient,),
        clock=clock,
    )


async def boom() -> None:
    raise Transient("upstream down")


async def ok() -> str:
    return "result"


async def test_opens_after_threshold_and_rejects_instantly():
    clock = FakeClock()
    breaker = make_breaker(clock)
    for _ in range(3):
        with pytest.raises(Transient):
            await breaker.call(boom)
    assert breaker.state == "open"
    # While open, the upstream is not called at all.
    with pytest.raises(CircuitOpenError):
        await breaker.call(ok)


async def test_half_opens_after_recovery_timeout_and_closes_on_success():
    clock = FakeClock()
    breaker = make_breaker(clock)
    for _ in range(3):
        with pytest.raises(Transient):
            await breaker.call(boom)
    clock.now += 61
    assert await breaker.call(ok) == "result"
    assert breaker.state == "closed"


async def test_half_open_failure_reopens():
    clock = FakeClock()
    breaker = make_breaker(clock)
    for _ in range(3):
        with pytest.raises(Transient):
            await breaker.call(boom)
    clock.now += 61
    with pytest.raises(Transient):
        await breaker.call(boom)
    assert breaker.state == "open"
    with pytest.raises(CircuitOpenError):
        await breaker.call(ok)


async def test_terminal_errors_do_not_trip():
    clock = FakeClock()
    breaker = make_breaker(clock)

    async def bad_request() -> None:
        raise Terminal("our payload was wrong")

    for _ in range(10):
        with pytest.raises(Terminal):
            await breaker.call(bad_request)
    assert breaker.state == "closed"


async def test_success_resets_consecutive_failures():
    clock = FakeClock()
    breaker = make_breaker(clock)
    for _ in range(2):
        with pytest.raises(Transient):
            await breaker.call(boom)
    await breaker.call(ok)
    for _ in range(2):
        with pytest.raises(Transient):
            await breaker.call(boom)
    # 2 + 2 with a success between: never reached the threshold of 3.
    assert breaker.state == "closed"


async def test_state_change_hook_fires():
    clock = FakeClock()
    events: list[tuple[str, str]] = []
    breaker = CircuitBreaker(
        "hooked",
        failure_threshold=1,
        recovery_timeout_s=60,
        counts_as_failure=(Transient,),
        clock=clock,
        on_state_change=lambda name, state: events.append((name, state)),
    )
    with pytest.raises(Transient):
        await breaker.call(boom)
    clock.now += 61
    await breaker.call(ok)
    assert events == [("hooked", "open"), ("hooked", "half_open"), ("hooked", "closed")]
