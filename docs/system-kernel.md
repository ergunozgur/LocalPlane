# Kernel & sysctl

In **System → Kernel**, choose **Observe kernel** for a read-only snapshot of
the local Linux agent’s view. It is not a history, a host-wide namespace
guarantee, or a record of what ran at boot. An earlier result remains dated after
a transient failure. Access denial or loss of agent support clears it.

## Investigate a difference

1. Check the UTC time, release and build. The live column reads eleven numeric
   `/proc/sys` entries: IPv4 and IPv6 forwarding, IPv4 reverse-path filtering
   (`all`), socket receive and listen limits, swappiness, overcommit mode,
   inotify watches, file handles, kernel log access and pointer restrictions.
   The network entries can be namespace-specific. A file value is not proof of
   intent, a successful load or the cause of the current runtime value.
2. Expand **Source order and masks**. The comparison uses systemd's file
   ordering, not a detection of the loader in use. For the same `.conf` basename
   in `sysctl.d`, `/etc` takes precedence over `/run`, `/usr/local/lib`, then
   `/usr/lib`. A selected link to `/dev/null` masks lower copies. A shadowed
   file contributes no lines. Sort the remaining files together by filename,
   not directory. For example, `80-network.conf` in `/usr/lib` comes after
   `10-local.conf` in `/etc`. Within that order the last supported exact
   assignment wins. Expand a row to compare values, files and line numbers.
3. Check the actual loader, any later runtime writers and the selected line.
   Forwarding can affect container and routed traffic; a discrepancy alone
   cannot identify who changed it. Observe again after investigating. There is
   no apply, adopt, module loading or reboot action here.

Only canonical unsigned decimal values are compared. Patterns (conservatively
matched by literal prefix), exclusions, optional assignments and unsupported
values leave affected rows unresolved. A separate `/lib/sysctl.d` is
loader-dependent; a merged `/lib` alias is not scanned twice. `/etc/sysctl.conf`
is separate, not automatically a final systemd override. A direct link from
`/etc/sysctl.d` to that file participates at the link's filename. Legacy-only
or disagreeing legacy values are ambiguous. A winning `/run` declaration may
be generated; a runtime-only value need not be a default. Neither is drift.
Other loaders, private configuration, credentials and later writes are not
reconstructed.

Missing live keys stay unknown. An uncertain origin anywhere in a key's
history blocks comparison even if another line is exact. A complete snapshot
can include runtime-only keys. Missing, ambiguous, generated or changing
evidence makes the snapshot partial; no usable facts means unavailable.
Unreadable active files, unsafe links, scan
limits or changes to the declaration evidence withhold comparisons. Two reads
also check for changes to each live scalar. This cannot exclude intervening
changes or make the snapshot atomic. Each scan examines at most 512 directory
entries and 96 drop-ins, 64 KiB per file, 1 MiB total, 4,096 characters per
line and 16 origins per key. A failed file read charges its full reserved
budget. Nonportable filenames or unsupported inputs can
limit coverage. Only bounded source paths and selected facts are returned,
not file contents, arbitrary values or error text.

## Boot and runtime clues

Release and build come from `/proc/sys/kernel/{osrelease,version}`. Only
standalone `ro`, `rw`, `quiet`, `debug`, `nosmp`, `noapic`, `nomodeset` and
`rootwait` tokens before `--` are selected. No boot values are returned.
`/proc/modules` supplies a count and selected loaded names, not built-ins,
parameters or a list of loadable code. Entropy is `random/entropy_avail` in
bits, not a random-source assessment. A nonzero `tainted` mask persists even
after a triggering condition disappears. `/run/reboot-required` is an optional
marker only: its absence cannot rule out a pending reboot, nor does its
presence establish a kernel update or a safe time to restart.
