# Compare recorded service startup settings

Use your existing Bearer or browser session on the current host:

```http
GET /api/v1/systemd/startup-audit?limit=20
```

For example, an entry in `services` might show (excerpt):

```json
{
  "canonical_id": "backup.service",
  "comparison": "enabled_inactive",
  "unit_file_state": "enabled",
  "unit_file_preset": "disabled",
  "active_state": "inactive",
  "sub_state": "dead",
  "service_type": "oneshot",
  "result": "success",
  "freshness": "current",
  "age_seconds": 18.3,
  "inventory_triggers": [{
    "object_id": "obj_32d88628243b93acdf82d4e5e3844310",
    "canonical_id": "nightly.timer",
    "freshness": "current",
    "age_seconds": 18.1
  }]
}
```

The preset is a default, not the recorded setting. An inactive oneshot can
have finished normally; `enabled_exited` means active but exited. A disabled
or static unit can be activated by another unit. `runtime_only` covers a
runtime mask, link or enablement, or a transient unit. The `transient` flag
is independent: a missing file state stays null. Inspect the exact `unit_file_state`
and use `GET /api/v1/systemd/units/{object_id}` for details. These comparisons
are neither failures nor predictions of what will run after reboot.

`inventory` describes the latest saved loaded-unit sweep, not all installed
files. No sweep gives `null`; failed, partial or stale data cannot establish
absence. Only services in that sweep count. A newer observation (including a
targeted read) supplies the row's facts and age, not new membership. Compare
`observation_sweep_id` with `inventory.sweep_id`. Up to four resolved active
listening/running sockets or waiting timers are shown only when neither end
has superseded the inventory observation. `trigger_count` counts those links,
not every possible activation path.

`comparison_count` excludes ordinary active/running enabled and inactive or
failed disabled/masked pairs. Unknown and unsupported combinations sort last,
after reviewable differences, then by comparison and canonical ID. Follow
`next_offset` as `offset` until null (`limit` 1–200, default 50). Reads never
refresh. Pages aren't pinned: restart paging if evidence changes or you get
409 `inventory_changed`. Authenticate again for 401; 404 means no host has
been recorded.
