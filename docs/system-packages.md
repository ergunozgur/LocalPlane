# Local package evidence

In **System → Packages**, choose **Observe packages** for a snapshot, not an update check against
repositories. It reads local files in the agent's namespace without invoking APT,
dpkg, a solver, a service or a shell. It cannot install, refresh, apply or reboot.
If inventory becomes unavailable, expand **Earlier inventory** to compare the
last readable list in this view. Losing access clears it.

## Reading the result

- Start with holds and newer versions. Rows keep the installed version and
  architecture together. A **candidate** here is the highest version seen for
  that exact package and architecture in the scanned lists, using Debian epoch,
  upstream and revision ordering. It can be equal or older. `all` is matched
  only to `all`. Held packages can have newer versions but are not included
  in the non-held newer count. The comparison count includes both held and
  non-held matches. All comparisons are limited to scanned lists: a disabled
  source can still have a cached file, and a missing list can hide a newer
  version. Neither count is a set of installable upgrades.
- The origin hint comes from the cached list's suite/component, not the
  installed package's provenance. Different hints for an equal version are
  ambiguous. A pocket name containing `security` is **not** a trusted security
  classification. No trusted advisory feed or signature verification is available
  through these inputs. Check vendor advisories and verify the configured
  sources, APT policy, pins, phasing, holds and dependency resolution separately.
- Age measures the oldest scanned list file's modification time at observation,
  not when the machine last checked the network. The console flags 24 hours or
  more as stale; a younger file is not proof of currency. Missing or future
  timestamps leave age unknown. The snapshot is not atomic. After an independent
  package change, observe again.
- The literal `APT::Periodic::Unattended-Upgrade` interval in a simple
  `20auto-upgrades` fragment is not the effective policy. The observer doesn't
  follow includes, evaluate hooks or infer a future run. The periodic upgrade
  stamp is a file timestamp, not proof of success. `/run/reboot-required` is
  a request marker, not a process or kernel assessment. Its absence cannot rule
  out a restart.

## Coverage

The reader recognizes Debian-style `/var/lib/dpkg/status` and standard
`/var/lib/apt/lists` binary indexes. It uses no distribution-name heuristic.
Missing or unreadable status, or no usable installed records, means inventory
unavailable; independent marker evidence can still be shown. No other package
manager is queried. Even a readable inventory is partial. An empty filter result
means no match in the **returned rows**, not no updates.

The reader accepts plain files, single gzip and XZ streams and single LZ4 frames
via optional system `liblz4.so.1` in the Debian multiarch library directory.
Unsupported layouts, missing codecs, corrupt streams and exceeded limits leave
gaps rather than producing a negative finding. It refuses symlinks and special
files. No repository URL, raw config, description, log or command output is
returned.

Limits: 16 MiB and 20,000 status paragraphs; 512 directory entries, 48 index
files, 100,000 paragraphs per index, 256 KiB per paragraph, 32 MiB per compressed
input, 64 MiB per expanded index and 128 MiB each for total index input and
expanded data. Failed decompressions can consume their entire allowance.
The worker allows eight seconds and 256 KiB of output. It returns at most
256 rows, holds first, then other newer versions,
then remaining packages. Totals describe usable scanned records before row
truncation. Filters run locally; only another explicit observation reads again.
