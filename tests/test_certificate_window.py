"""Offline certificate-date checks; no service, key generation or trust store."""

import base64
import importlib.util
import io
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

SPEC = importlib.util.spec_from_file_location(
    "checker", Path(__file__).parents[1] / "scripts/check_certificate_window.py"
)
checker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(checker)

# Synthetic X.509 template made with `openssl asn1parse -genconf`. Public-key
# and signature fields contain dummy text. Vary equal-length fields in memory.
TEMPLATE = base64.b64decode(
    b"MIHCMIGqoAMCAQICAQEwBQYDK2VwMBsxGTAXBgNVBAMMEHN5bnRoZXRpYyBpc3N1"
    b"ZXIwHhcNMjYwMTAxMDAwMDAwWhcNMjgwMTAxMDAwMDAwWjAbMRkwFwYDVQQDDBBz"
    b"eW50aGV0aWMgc2VydmVyMCowBQYDK2VwAyEAbm9uc2VjcmV0LXBsYWNlaG9sZGVy"
    b"LW5vdC1hLWtleSGjEzARMA8GA1UdEwEB/wQFMAMBAf8wBQYDK2VwAwwAcGxhY2Vo"
    b"b2xkZXI="
)
LEAF = TEMPLATE.replace(b"\x01\x01\xff", b"\x01\x01\x00")
INTERMEDIATE = TEMPLATE.replace(b"issuer", b"parent").replace(b"server", b"issuer").replace(
    b"280101", b"270101"
)
START = datetime(2026, 1, 1, tzinfo=UTC)
END = datetime(2028, 1, 1, tzinfo=UTC)
SECOND = timedelta(seconds=1)


def pem(der):
    return b"-----BEGIN CERTIFICATE-----\n" + base64.encodebytes(der) + b"-----END CERTIFICATE-----\n"


@pytest.mark.parametrize(("now", "code", "state"), [
    (START - SECOND, 2, "not-yet-valid"),
    (START, 0, "valid"),
    (END - timedelta(days=30) - SECOND, 0, "valid"),
    (END - timedelta(days=30), 1, "expiring"),
    (END - SECOND, 1, "expiring"),
    (END, 3, "expired"),
    (END + SECOND, 3, "expired"),
])
def test_window_boundaries(capsys, now, code, state):
    assert checker.main([], io.BytesIO(pem(LEAF)), now=now) == code
    out, err = capsys.readouterr()
    assert not err
    assert out.startswith(f"{state} checked=")
    assert "warn_days=30 expires_first=#1\n" in out
    assert f"#1 {state} not_before=2026-01-01T00:00:00Z not_after=2028-01-01T00:00:00Z" in out
    assert out.endswith(f"remaining_seconds={int((END - now).total_seconds())}\n")


def test_earlier_intermediate_and_custom_horizon(capsys):
    data = (pem(LEAF) + b"\n" + pem(INTERMEDIATE)).replace(b"\n", b"\r\n")
    now = datetime(2026, 12, 31, tzinfo=UTC)
    assert checker.main(["--warn-days", "0"], io.BytesIO(data), now=now) == 0
    assert checker.main(["--warn-days", "1"], io.BytesIO(data), now=now) == 1
    out, err = capsys.readouterr()
    assert not err and "synthetic" not in out
    assert "warn_days=1 expires_first=#2\n#1 valid " in out
    assert "#2 expiring not_before=2026-01-01T00:00:00Z not_after=2027-01-01T00:00:00Z remaining_seconds=86400" in out


def test_future_certificate_and_expired_certificate(capsys):
    future = LEAF.replace(b"260101", b"270201")
    data = pem(future) + pem(INTERMEDIATE)
    assert checker.main([], io.BytesIO(data), now=datetime(2027, 1, 1, tzinfo=UTC)) == 3
    out = capsys.readouterr().out
    assert out.startswith("expired ") and "#1 not-yet-valid" in out and "#2 expired" in out


@pytest.mark.parametrize("data", [
    b"", b"\n", b"unrelated\n" + pem(LEAF), pem(LEAF) + b"trailing",
    pem(LEAF) + b"-----BEGIN OTHER-----\nmarker\n-----END OTHER-----",
    pem(LEAF) + pem(INTERMEDIATE)[:-10], pem(LEAF[:-1]), pem(b"not DER"),
    pem(LEAF + b"trailing"), pem(LEAF + INTERMEDIATE), pem(LEAF).replace(b"MIHC", b"!!!!"),
    pem(LEAF.replace(b"260101", b"290101")), pem(LEAF.replace(b"260101", b"260230")),
    pem(LEAF) * (checker.MAX_CERTS + 1),
])
def test_invalid_never_prints_partial_result_or_input(data, capsys):
    assert checker.main([], io.BytesIO(data), now=START) == 4
    assert capsys.readouterr() == ("", "invalid: expected a complete public certificate bundle\n")


def test_bounded_read():
    stream = io.BytesIO(pem(LEAF) + b" " * checker.MAX_BYTES)
    assert checker.main([], stream, now=START) == 4
    assert stream.tell() == checker.MAX_BYTES + 1


@pytest.mark.parametrize(("tail", "code"), [(b"extra", 4), (None, 5), (b"", 0)])
def test_short_read_needs_eof(tail, code, capsys):
    chunks = iter([pem(LEAF), tail, b""])

    class Stream:
        def read(self, size):
            return next(chunks)

    assert checker.main([], Stream(), now=START) == code
    out, err = capsys.readouterr()
    assert bool(out) == (code == 0)
    assert "extra" not in err


@pytest.mark.parametrize("args", [["--warn-days", n] for n in ("-1", "1.5", "3651", "9" * 5000)]
                         + [["--warn-days"], ["/do/not/echo"]])
def test_bad_options(args, capsys):
    assert checker.main(args, None) == 4
    assert capsys.readouterr() == ("", f"invalid arguments; {checker.USAGE}\n")


@pytest.mark.parametrize("error", [FileNotFoundError("marker"), subprocess.TimeoutExpired("marker", 2)])
def test_parser_failure_is_bounded_and_redacted(monkeypatch, capsys, error):
    def fail(argv, **kwargs):
        assert argv[:2] == ["/usr/bin/openssl", "x509"]
        assert kwargs["timeout"] == 2 and kwargs["input"] == LEAF
        assert kwargs["stderr"] == subprocess.DEVNULL
        assert kwargs["env"] == {"LC_ALL": "C", "OPENSSL_CONF": "/dev/null"}
        raise error

    monkeypatch.setattr(subprocess, "run", fail)
    assert checker.main([], io.BytesIO(pem(LEAF)), now=START) == 5
    assert capsys.readouterr() == ("", "unavailable: could not read input or run OpenSSL\n")
