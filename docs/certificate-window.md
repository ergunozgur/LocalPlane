# Check certificate lifetime before maintenance

From the source checkout, use Python 3.11+ and trusted OpenSSL 3 at
`/usr/bin/openssl`. Supply **only the public PEM bundle** intended for
[direct HTTPS](../README.md), leaf first, followed by any intermediates.
Never supply a private key or combined certificate/key file.

```sh
python3 scripts/check_certificate_window.py --warn-days 14 < public-bundle.pem
```

Choose enough days to cover downtime and renewal lead time. The default is
30; accepted values are 0–3650 whole days of 24 hours. Stdin is limited to
64 KiB and eight standard `CERTIFICATE` blocks, with no other content except
blank lines. Each OpenSSL invocation has a two-second timeout.

The summary names the first expiry by input position (`#1` is the leaf;
first in input order wins ties). Each row shows UTC dates and signed seconds
to expiry at the reported check time. Check the local clock before relying
on the result. The highest applicable date code wins:

| Exit | Meaning |
| --- | --- |
| 0 `valid` | All supplied windows extend beyond the warning horizon. |
| 1 `expiring` | Expiry is within the horizon, including its exact boundary. |
| 2 `not-yet-valid` | The start time has not arrived. |
| 3 `expired` | The end time has arrived or passed. |
| 4 `invalid` | Correct the arguments or supply a complete, parseable bundle. No partial result. |
| 5 `unavailable` | Check stdin and OpenSSL availability or timeout, then retry. |

Review any flagged position and recheck the proposed replacement bundle
before downtime. This offline source tool checks dates only. It cannot tell
what a service serves, whether the chain is complete, ordered or trusted,
or whether signatures, hostname, key match or revocation checks would pass.
It does not configure, renew or reload anything.
