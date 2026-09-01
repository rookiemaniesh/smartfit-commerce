"""Error taxonomy for the job pipeline.

The split matters because it drives retry behaviour: TerminalJobError (and
ConfigMissingError) mean "retrying cannot help" — bad payload, missing API
key, invalid image — and become an immediate UnrecoverableError for BullMQ.
Everything else is presumed transient (network, 5xx, breaker open) and goes
through BullMQ's attempts/backoff schedule.
"""


class TerminalJobError(Exception):
    """A failure that no amount of retrying will fix."""
