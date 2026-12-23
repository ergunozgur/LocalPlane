"""On-demand, single-flight filesystem collection outside the serving process.

SIGKILL is a request, not a kernel-I/O cancellation guarantee. The process-wide slot
is retained until poll() actually observes/reaps exit, even after a request timed out.
No replacement child, waiter thread, permanent worker or unbounded wait is created.
"""

from __future__ import annotations

import json
import os
import selectors
import signal
import threading
import time
from typing import Any, Callable

from localplane.protocol.storage import (
    OUTPUT_BYTES, TOTAL_SECONDS, WORK_SECONDS, StorageObservation,
)
from localplane.agent.providers.storage_worker import collect, KernelEvidence


class CollectionFailure(Exception):
    def __init__(self, reason: str = "Collector returned unreadable or incomplete evidence."):
        super().__init__(reason)


class CollectionTimeout(CollectionFailure):
    pass


class CollectionBusy(Exception):
    pass


WORKLOAD_OUTPUT_BYTES = 256 * 1024


class CollectionChild:
    """Fork without an exec-error-pipe handshake that could block the parent.

    Only fixed, already-imported collection code runs in the child. Inherited locks may
    prevent a child from progressing; the same deadline/retained-slot rule handles that.
    No inherited serving sockets or other descriptors are kept in the child.
    """

    def __init__(self, job: Callable[[Callable[[], None]], dict] | None = None, *,
                 output_limit: int | None = None) -> None:
        reader, writer = os.pipe2(os.O_CLOEXEC)
        try:
            self.stdout = os.fdopen(reader, "rb", buffering=0)
        except BaseException:
            os.close(reader)
            os.close(writer)
            raise
        try:
            pid = os.fork()
        except BaseException:
            self.stdout.close()
            os.close(writer)
            raise
        if pid == 0:
            try:
                os.closerange(0, writer)
                # Cover descriptors above a subsequently lowered RLIMIT_NOFILE too.
                # On kernels without efficient close-range support this may consume the
                # child's deadline, but never adds a parent wait or replacement child.
                os.closerange(writer + 1, 2**31 - 1)
                def work() -> None:
                    os.write(writer, b'{"event":"work"}\n')
                answer = job(work) if job else collect(KernelEvidence(), work).as_dict()
                encoded = json.dumps({"result": answer}, ensure_ascii=True).encode() + b"\n"
                if output_limit is not None:
                    if len(encoded) > output_limit:
                        return  # finally exits; parent rejects EOF without a result
                elif job and len(encoded) + 2048 > WORKLOAD_OUTPUT_BYTES:
                    encoded = b'{"result":{"reason":"budget"}}\n'
                elif len(encoded) + 128 * 32 > OUTPUT_BYTES:
                    encoded = json.dumps({"result": StorageObservation("unavailable", "Response exceeded its byte limit.").as_dict()}).encode() + b"\n"
                view = memoryview(encoded)
                while view:
                    written = os.write(writer, view)
                    view = view[written:]
            except BaseException:
                pass  # EOF without an answer is unavailable; never leak exception paths.
            finally:
                os._exit(0)
        os.close(writer)
        self.pid = pid
        self.returncode: int | None = None

    def poll(self) -> int | None:
        if self.returncode is None:
            try:
                pid, status = os.waitpid(self.pid, os.WNOHANG)
            except ChildProcessError:
                # An external SIGCHLD reaper already consumed this exact child.
                self.returncode = 0
                return self.returncode
            if pid:
                self.returncode = os.waitstatus_to_exitcode(status)
        return self.returncode

    def kill(self) -> None:
        os.kill(self.pid, signal.SIGKILL)


class CollectionSlot:
    """A process-wide slot per collection family. No queue or replacement until reap."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._child: Any = None

    def _run(self, spawn: Callable, receive: Callable) -> dict:
        if not self._lock.acquire(blocking=False):
            raise CollectionBusy("Another filesystem request is in progress.")
        try:
            if self._child is not None:
                if self._child.poll() is None:
                    raise CollectionBusy("The previous collector has not been reaped. No new read started.")
                self._child = None
            try:
                self._child = spawn()
                return receive(self._child)
            finally:
                if self._child is not None:
                    if self._child.poll() is None:
                        try:
                            self._child.kill()
                        except OSError:
                            pass
                    if self._child.stdout is not None:
                        self._child.stdout.close()
                    # Never clear the slot merely because kill() succeeded.
                    if self._child.poll() is not None:
                        self._child = None
        finally:
            self._lock.release()

    @staticmethod
    def _receive(child: Any, deadline: float | None = None, limit: int = OUTPUT_BYTES) -> dict:
        assert child.stdout is not None
        os.set_blocking(child.stdout.fileno(), False)
        total_deadline = deadline if deadline is not None else time.monotonic() + TOTAL_SECONDS
        work_deadline = None
        pending = bytearray()
        received = 0
        answer = None

        def checked_time() -> float:
            now = time.monotonic()
            # A late wakeup can cross both limits. Neither identifies a slow mount.
            if work_deadline is not None and now >= work_deadline:
                if now >= total_deadline:
                    raise CollectionTimeout("Collection timed out: both limits had expired when checked.")
                raise CollectionTimeout(f"Collection timed out: the {int(WORK_SECONDS * 1000)} ms work limit expired.")
            if now >= total_deadline:
                raise CollectionTimeout(f"Collection timed out: the {int(TOTAL_SECONDS * 1000)} ms overall limit expired.")
            return now

        with selectors.DefaultSelector() as selector:
            selector.register(child.stdout, selectors.EVENT_READ)
            while True:
                end = total_deadline if work_deadline is None else min(total_deadline, work_deadline)
                if not selector.select(end - checked_time()):
                    checked_time()
                    raise CollectionTimeout("Collection wait ended without a result; no limit was confirmed expired.")
                chunk = os.read(child.stdout.fileno(), 8192)
                checked_time()  # Readiness is not receipt, including final EOF.
                if not chunk:
                    if answer is None or pending:
                        raise CollectionFailure()
                    return answer
                received += len(chunk)
                if received > limit:
                    raise CollectionFailure("Collector output exceeded the 512 KiB response limit.")
                pending.extend(chunk)
                while b"\n" in pending:
                    line, _, rest = pending.partition(b"\n")
                    pending = bytearray(rest)
                    message = json.loads(line)
                    now = checked_time()  # Parsing must finish before resetting a work deadline.
                    if message == {"event": "work"} and answer is None:
                        work_deadline = now + WORK_SECONDS
                    elif (isinstance(message, dict) and set(message) == {"result"}
                          and isinstance(message["result"], dict) and answer is None):
                        answer = message["result"]
                    else:
                        raise CollectionFailure()


class StorageCollector(CollectionSlot):
    @staticmethod
    def _spawn() -> CollectionChild:
        return CollectionChild()

    def observe(self) -> dict:
        try:
            return self._run(self._spawn, self._receive)
        except CollectionBusy as exc:
            return StorageObservation("busy", str(exc)).as_dict()
        except CollectionFailure as exc:
            return StorageObservation("unavailable", str(exc)).as_dict()
        except ValueError:
            return StorageObservation("unavailable", "Collector returned malformed evidence.").as_dict()
        except OSError:
            return StorageObservation("unavailable", "Collector could not be started or read.").as_dict()


COLLECTOR = StorageCollector()
