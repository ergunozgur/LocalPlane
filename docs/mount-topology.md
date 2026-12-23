# Which devices back this Linux mount?

Use the mount ID and major:minor **from the same current mountinfo row** in
the reporting thread's mount namespace. For example, for a row beginning
`23 1 259:2 / /srv ...`, run locally from a checkout:

```sh
PYTHONPATH=src python -m localplane.mount_topology 23 259:2
```

Check the namespace, mount point and filesystem root in the result. The
selector is not a saved identity: the report takes a new sample and never
imports an earlier storage or device report. A different mount ID can refer
to the same device, including a bind of a subtree. This traces a mount table
entry, **not** which mount is visible through a pathname. It never opens the
mount point or resolves a mount source string, alias or `/dev` node.

Read indented branches from the selected ext4/XFS row:

* `partition` → `parent` follows the containing block device, not a name
  suffix. Sizes are kernel `size` sectors × 512 bytes, not filesystem free
  space. Do not sum partitions, parents or overlapping branches.
* `leg` follows a sysfs `slaves` link. A mapper or RAID can expose several,
  share a lower device or hide other members. Empty links don't establish a
  physical disk. PCI functions and USB ancestors appear nearest first;
  USB connection speed is not measured throughput.
* `md/degraded` is the kernel's degraded member count when readable;
  `md/raid_disks` is the configured count, not the number of visible legs.
  Zero degraded does not establish health. Temperature is the NVMe controller's
  own labelled Composite hwmon channel, not a partition reading or a failure
  threshold. The driver may cache readings. A stable sensor fault or disabled
  channel explains why no temperature is shown; neither diagnoses the disk.
  Missing, conflicting or changing readings remain unknown. No SMART command,
  device control, daemon or privilege elevation is involved.

The report uses procfs `thread-self` rather than assuming a numeric PID is
the same across namespaces. A missing or masked sysfs leaves mount evidence
available without a backing claim. The report compares two walks of the
block indexes, pinned device ancestry and available disk sequence numbers,
bracketed by namespace and full mount table checks. Even unrelated mount
churn can require a retry. The scan is not atomic. A reused number before
sampling, changes that revert between checks and hidden layers cannot be
ruled out. A bridge may hide the identity of the media behind it. On unplug,
change or unknown results, obtain a fresh row and rerun. Never use this as
authorization to remove or write a disk.

The scan bounds mountinfo to 1 MiB, sysfs paths to 48 components, traversal
to 16 block visits and 16 legs per block per walk, and sensor listings to
128 entries each. It rejects samples taking over five seconds including
suspend time; this is a freshness check, not an interrupt for a blocked
kernel read.

For private synthetic fixtures only, pass **both** `--mountinfo FILE` and
`--sysfs DIRECTORY` from the same fixture, with a sibling `ns/mnt` symlink
beside `FILE` containing the namespace token (e.g. `mnt:[42]`). Alternate
inputs cannot prove capture time, origin or co-sampling. Use trusted local
trees without nested mounts, not arbitrary archives. This report is separate
from `localplane.device_bindings` and the storage provider.
