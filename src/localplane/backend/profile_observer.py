"""One independent receiver for one final call on an authenticated bus connection.

The writer alone prepares and sends the message. Before sending, it gives
this child the already checked connection and the reply coordinates. No
listener, reconnect, call forwarding or retry. stdin remains open for the
entire Apply scope, including any subsequent Reapply. A receipt requires
BOTH a matching method return and EOF from that scope, in either order.
"""
from __future__ import annotations

from contextlib import ExitStack, closing
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import selectors
import socket
import sqlite3
import subprocess
import sys
from threading import Thread
import time
from typing import Callable

from localplane.agent.providers.profile_nm import receive_completion, reply_coordinates


def _ready(stream, timeout):
    with selectors.DefaultSelector() as selector:
        selector.register(stream, selectors.EVENT_READ)
        if timeout <= 0 or not selector.select(timeout):
            raise TimeoutError


def _finish(child):
    # This endpoint is not handed to either observer or any later child.
    # Only the end of Apply (or the loss of the writer) closes it.
    child.stdin.close()
    try:
        child.wait(timeout=6)
    except subprocess.TimeoutExpired:
        # A late reply can still reach the observer. Not proof either way.
        Thread(target=child.wait, daemon=True).start()
    finally:
        child.stdout.close()


@dataclass
class Dispatch:
    scope: ExitStack
    database: Path
    event_id: str
    before_send: Callable[[], float] | None = field(default=None, init=False)
    _child: subprocess.Popen | None = field(default=None, init=False)
    _connection: object = field(default=None, init=False)
    _binding: str = field(default="", init=False)

    def prepare(self, connection, binding):
        """Start before final stable sampling. The child waits on stdin, not the bus."""
        if self._child is not None:
            raise ValueError("Dispatch already prepared")
        # A filesystem lookup can stall. Finish it before the writer samples
        # the two settings layers and checks the accepted connection.
        self.database = self.database.resolve()
        child = self._child = subprocess.Popen(
            [sys.executable, "-P", "-m", "localplane.backend.profile_observer"],
            pass_fds=(connection.sock.fileno(),), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, bufsize=0,
        )
        self.scope.callback(_finish, child)
        # The provider's existing four-second step budget includes this wait.
        _ready(child.stdout, 4)
        if child.stdout.read(1) != b"R":
            raise OSError("Observer unavailable")
        self._connection, self._binding = connection, binding

    def call(self, connection, message, timeout):
        child = self._child
        if child is None or connection is not self._connection or timeout <= 0:
            raise ValueError("Unprepared profile dispatch")
        self._connection = None
        method, owner, caller, serial = reply_coordinates(connection, message)
        # No settings, credentials or message bodies in arguments or storage.
        request = json.dumps([str(self.database), self.event_id, self._binding, method,
                              owner, caller, serial, connection.sock.fileno()]).encode() + b"\n"
        if len(request) > 4096 or child.stdin.write(request) != len(request):
            raise OSError("Incomplete observer handoff")
        if self.before_send:
            try:
                timeout = min(timeout, self.before_send())
            except Exception:
                # The child has coordinates but nothing was sent. End this
                # dedicated stream so it cannot wait for an impossible ACK.
                connection.sock.shutdown(socket.SHUT_RDWR)
                raise
        deadline = time.monotonic() + timeout
        connection.sock.settimeout(min(timeout, 1.5))
        connection.send(message, serial=serial)
        _ready(child.stdout, deadline - time.monotonic())
        return child.stdout.read(1) == b"+" and time.monotonic() <= deadline


def _observe():
    os.write(1, b"R")
    _ready(0, 5)
    database, event, binding, method, owner, caller, serial, fd = json.loads(
        sys.stdin.buffer.readline(8192))
    with socket.socket(fileno=fd) as sock:
        if not receive_completion(sock, method, owner, caller, serial):
            return
    try:
        os.write(1, b"+")
    except BrokenPipeError:
        pass  # The writer died; we still own its matching reply.
    _ready(0, 90)
    if os.read(0, 1) != b"":
        return
    with closing(sqlite3.connect(Path(database).as_uri() + "?mode=rw", uri=True)) as db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA synchronous=FULL")
        with db:
            db.execute("""
                INSERT INTO profile_call_receipts
                    (dispatch_id, method, binding_digest, caller, serial, observed_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """, (event, method, binding, caller, serial, datetime.now(timezone.utc).isoformat()))


if __name__ == "__main__":
    _observe()
