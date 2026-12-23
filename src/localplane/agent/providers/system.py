"""One process-wide, non-queueing slot for transient System reads."""

import os
import signal
import time
from typing import Callable

from localplane.agent.providers.storage import (
    CollectionBusy, CollectionChild, CollectionSlot, CollectionTimeout,
)
from localplane.protocol.wire import (
    SYSTEM_OBSERVATION_SECONDS, SYSTEM_OUTPUT_BYTES, ErrorCode, ProtocolError,
)


class _SystemChild(CollectionChild):
    def __init__(self, collect: Callable[[], dict]) -> None:
        def job(_work):
            # Include any fixed clock bus reader in timeout cleanup. No storage
            # work events: these providers have a single overall deadline.
            os.setsid()
            return collect()

        super().__init__(job, output_limit=SYSTEM_OUTPUT_BYTES)

    def kill(self) -> None:
        try:
            os.killpg(self.pid, signal.SIGKILL)
        except ProcessLookupError:
            # Deadline before setsid: no provider has started yet.
            super().kill()


class SystemCollector(CollectionSlot):
    def observe(self, collect: Callable[[], dict]) -> dict:
        deadline = time.monotonic() + SYSTEM_OBSERVATION_SECONDS
        try:
            return self._run(
                lambda: _SystemChild(collect),
                lambda child: self._receive(child, deadline, SYSTEM_OUTPUT_BYTES),
            )
        except CollectionBusy:
            raise ProtocolError(ErrorCode.SYSTEM_BUSY, "System collector is busy.") from None
        except CollectionTimeout:
            raise ProtocolError(ErrorCode.TIMEOUT, "System collection timed out.") from None
        except Exception:
            # Includes a failed fork, oversize output, incomplete frame or
            # provider failure. Never forward child output or exception text.
            raise ProtocolError(ErrorCode.PROVIDER_ERROR, "System collection failed.") from None


COLLECTOR = SystemCollector()
