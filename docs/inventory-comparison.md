# Compare two saved Docker inventories

In **Workloads → Compare saved inventories**, choose a left and right inventory
and select **Compare IDs**. The list covers the most recent 200 sweeps across
all providers on this host, regardless of the Workloads group filter. **Reload
saved list** reads stored data, not Docker. **Swap sides** reverses a submitted
comparison. Use **Show all differences** if either list is truncated.

**Inspect** reads the stored record for one exact object ID. The timestamp
shows when the console read the record. The name, Docker ID and Engine image ID
are not historical snapshots of either inventory. Names can be reused, and a
record may no longer be available. Rereading the Workloads list does not update
an open record. Choose **Back to comparison** and **Inspect** again for a new
read without changing the selected inventories.

## API

Use the authenticated `GET /api/v1/observations/sweeps` list to pick two distinct
`docker.containers.observe` inventory sweep IDs on this host. With the same
Bearer or browser session authentication:

```http
GET /api/v1/observations/sweeps/compare?left=sweep_11111111111111111111111111111111&right=sweep_22222222222222222222222222222222&limit=1
```

```json
{
  "coverage": "observed_ids_only",
  "left_sweep_id": "sweep_11111111111111111111111111111111",
  "right_sweep_id": "sweep_22222222222222222222222222222222",
  "left_only": ["obj_33333333333333333333333333333333"],
  "right_only": [],
  "left_only_count": 2,
  "right_only_count": 0,
  "shared_count": 4,
  "truncated": true
}
```

`left_only` means recorded on the left but not the right, regardless of time
order. These are LocalPlane object IDs, not names. All counts use the full saved
sets; shared IDs are counted, not returned. Each difference is sorted by object
ID and capped separately by `limit` (default 50). If truncated,
repeat with `limit=200` for all differences.

Only successful Docker inventories with no recorded gaps, exactly matching known
provider versions and at most 200 distinct observations each are eligible.
The original daemon list count is not stored; malformed entries can be skipped.
The result shows recorded membership, not proven absence, creation, deletion
or current state.
Zero recorded IDs do not prove an empty daemon. This read never refreshes inventory.

Authenticate again for `401`. Choose a different pair for `404` (unknown or
outside this host) or `409 incompatible_inventory`. A `409` with
`invalid_inventory_membership` means the saved observations are incomplete or
inconsistent. For `422`, send each parameter once, without filters, using IDs
as listed and a decimal limit from 1 to 200 without leading zeros.
