# Compare container pressure

Open **Workloads**, select a running container and go to **Resources → Pressure and limits**.
Choose **Observe pressure**, wait through the activity you want to investigate, then
choose **Reobserve pressure**. Each click requests one read of the init process’s
cgroup, independently of Docker usage. There is no background sampling.

- **Counter changes** show increases between the reads. For instance, CPU throttling
  events count occurrences; throttled time is in microseconds. A decrease is an
  unknown change, not a negative value or a wraparound.
- **Stall time added** uses cumulative PSI totals, not the recent average percentages
  in the snapshots. Some and full overlap. Do not add them.
- **Snapshot gauges** show memory and PID counts at each read. Inspect the snapshots
  for local and ancestor limits. A local `max` does not exclude an ancestor limit.

Check both read windows and any gaps. Matching identities at the endpoints cannot
prove uninterrupted operation or a stable clock. If the selection or identity changes,
refresh Docker inventory and select again. For overlapping or repeated observations,
start a fresh pair. Missing evidence is not zero pressure.

Reobserving compares against the latest read. **Reset pressure** clears the reads
without requesting another. Leaving Resources also clears them. There is no saved
series or export. For two already available response files, see the separate
[offline comparison](pressure-interval.md).

Comparison needs Web Crypto in a secure browser context to verify the container
identity. Without it you can still inspect an individual snapshot for the selected
inventory record. That snapshot cannot be used for a later comparison.
