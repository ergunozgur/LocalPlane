"""Check only the dates of a leaf-first public PEM bundle on stdin."""

import base64
import re
import subprocess
import sys
from datetime import UTC, datetime, timedelta

MAX_BYTES = 64 * 1024
MAX_CERTS = 8
BEGIN = b"-----BEGIN CERTIFICATE-----"
END = b"-----END CERTIFICATE-----"
USAGE = "usage: check_certificate_window.py [--warn-days 0..3650] (public PEM on stdin)"


def read_bundle(stream) -> bytes:
    # A short read need not be EOF. Never report on just a complete prefix.
    if stream is None:
        raise OSError
    data = bytearray()
    while len(data) <= MAX_BYTES:
        chunk = stream.read(MAX_BYTES + 1 - len(data))
        if chunk is None:  # Nonblocking input is not ready.
            raise OSError
        if not chunk:
            return bytes(data)
        data.extend(chunk)
    raise ValueError


def certificates(data: bytes) -> list[bytes]:
    result = []
    body = None
    for line in data.replace(b"\r\n", b"\n").split(b"\n"):
        if body is None:
            if not line.strip(b" \t"):
                continue
            if line != BEGIN or len(result) == MAX_CERTS:
                raise ValueError
            body = bytearray()
        elif line == END:
            der = base64.b64decode(body, validate=True)
            if not der or base64.b64encode(der) != body:
                raise ValueError
            result.append(der)
            body = None
        elif line:
            body.extend(line)
        else:
            raise ValueError
    if body is not None or not result:
        raise ValueError
    return result


def window(der: bytes) -> tuple[datetime, datetime]:
    parsed = subprocess.run(
        ["/usr/bin/openssl", "x509", "-inform", "DER", "-outform", "DER",
         "-dateopt", "iso_8601", "-dates", "-passin", "pass:"],
        input=der, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=2,
        env={"LC_ALL": "C", "OPENSSL_CONF": "/dev/null"},
    )
    if parsed.returncode < 0:
        raise OSError
    if parsed.returncode:
        raise ValueError
    # x509 can stop after one object. Require the entire payload to round trip.
    before, after, encoded = parsed.stdout.split(b"\n", 2)
    if encoded != der:
        raise ValueError
    start = datetime.strptime(before.decode("ascii"), "notBefore=%Y-%m-%d %H:%M:%SZ")
    end = datetime.strptime(after.decode("ascii"), "notAfter=%Y-%m-%d %H:%M:%SZ")
    if start > end:
        raise ValueError
    return start.replace(tzinfo=UTC), end.replace(tzinfo=UTC)


def timestamp(instant: datetime) -> str:
    return instant.isoformat().replace("+00:00", "Z")


def report(windows: list[tuple[datetime, datetime]], now: datetime, days: int) -> int:
    states = ("valid", "expiring", "not-yet-valid", "expired")
    first = min(range(len(windows)), key=lambda i: windows[i][1])
    worst = 0
    lines = []
    for i, (start, end) in enumerate(windows, 1):
        remaining = end - now
        if now >= end:
            code = 3
        elif now < start:
            code = 2
        elif remaining <= timedelta(days=days):
            code = 1
        else:
            code = 0
        worst = max(worst, code)
        lines.append(
            f"#{i} {states[code]} not_before={timestamp(start)} not_after={timestamp(end)} "
            f"remaining_seconds={int(remaining.total_seconds())}"
        )
    print(f"{states[worst]} checked={timestamp(now)} warn_days={days} expires_first=#{first + 1}")
    print(*lines, sep="\n")
    return worst


def main(args, stream, *, now=None) -> int:
    days = 30
    if args in (["-h"], ["--help"]):
        print(USAGE)
        return 0
    if args:
        if (
            len(args) != 2 or args[0] != "--warn-days"
            or not re.fullmatch("[0-9]{1,4}", args[1]) or int(args[1]) > 3650
        ):
            print("invalid arguments;", USAGE, file=sys.stderr)
            return 4
        days = int(args[1])
    try:
        bundle = certificates(read_bundle(stream))
        windows = [window(der) for der in bundle]
    except ValueError:
        print("invalid: expected a complete public certificate bundle", file=sys.stderr)
        return 4
    except (OSError, subprocess.TimeoutExpired):
        print("unavailable: could not read input or run OpenSSL", file=sys.stderr)
        return 5
    return report(windows, (now or datetime.now(UTC)).replace(microsecond=0), days)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], getattr(sys.stdin, "buffer", None)))
