# Compare two workload pressure reads

With the project's Python dependencies installed, pipe **one UTF-8 JSON array**
`[earlier, later]` of two complete `WorkloadEvidence` pressure responses (at most
512 KiB together) to the command. From the repository root, for example:

```sh
PYTHONPATH=src python -m localplane.pressure_interval < pair.json
```

Use trusted, unmodified responses. The command neither collects nor saves samples.
It checks the host and derived object ID, full container ID and entire reported
init identity (including boot, engine, namespaces and cgroup). Inventory selection
may repeat; pressure observation IDs must differ. Read windows must have positive
duration and a strict gap in the supplied order. Use timestamped reads with known
UTC offsets. Matching endpoints cannot prove continuous identity or clock stability.

On `status: compared`, `coverage` and each `gauges` pair are ordered earlier,
later. For example, `cpu_throttled_us` rising from `"100"` to `"123"` gives
`"cpu_throttled_us":"23"` in `counter_deltas`; falling memory appears as
`"memory_current_bytes":["400","350"]`. Counts and microseconds are decimal
strings. Stall totals are separate for each resource and `some`/`full` scope.
Do not add overlapping scopes. These are selected cgroup readings, not a census;
read windows do not give exact sample times, rates or utilization percentages.

`{"unknown":"reset"}` means a counter fell. Missing values, partial source
files, repeated stall scopes and out-of-range values also give per-reading
unknowns, not zeros. A non-comparable pair returns only `status: unknown` and
a reason; use a fresh, ordered pair from the same generation. Invalid input
returns `invalid_input` and exit code 2; valid pairs exit 0.
