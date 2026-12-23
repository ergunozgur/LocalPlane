# Network: interfaces, traffic and settings

**Network → Interfaces** shows stored RX (received) and TX (sent) totals.
Where readings can be compared, the two small traces show conditional average
bytes/second in storage order, with a shared scale **within each interface**.
Open the totals for that interface’s **Traffic** tab. **Link state** shows
carrier and operational state differences between dated samples, not the
exact moment or cause of a transition. A cumulative change count alone
cannot date an event.

In **Network → Traffic**, select an interface in **Counters**. **Totals** compares the latest stored byte
counters for all interfaces. They may have different sample times and can reset.
The detailed table below separates RX and TX errors and drops, shows inventory
membership and freshness, and supports filtering, sorting and **Set baseline**.

The chart uses the last recorded sweeps, not a sliding window ending now.
Columns are equally spaced in storage order, not elapsed time. Focus or point
at a column for exact readings or the interval, byte difference and average.
For comparable physical samples, the chart divides each difference by its
own elapsed seconds **if continuous**. This is not a live speed. Neither
device generation nor boot continuity is proven. Gaps, decreases,
clock reversals and conflicting identity evidence break comparisons. Separate
totals can still be displayed without asserting continuity. Unknown is not zero.

**Re-read history** reads the store only. **Observe network** requests a new
observation. Baseline differences require the two readings to be adjacent and
comparable in stored history. If another observation intervened, set a new
baseline. If history has not caught up with the list, re-read history.
No background sampling is started. The authenticated
`GET /api/v1/network/traffic` returns at most 24 network sweeps (`limit=1…24`)
for the selected host from the last 512 saved sweeps across the store, subject
to a 1,024-reading budget. Oversized or invalid fact records can leave gaps.
The response omits raw evidence and returns unknown for counters outside the
exact nonnegative JavaScript integer range.

Open an interface → **Configure** (or search its ID and “Configure”) to
preview a supported saved IP profile. Preview cannot save or apply it.
Leaving or re-reading discards the draft, not a published Run. Only the separate
[static IPv4 workflow](connectivity.md#apply-and-keep-static-ipv4) offers Apply and Keep.
**MTU controls** beside the MTU
on Overview and Configure leads to **Intent and drift → Reconcile MTU**,
with separate eligibility, planning and confirmation. **Network → Uplinks**
lets you select stored routes, preview metrics and check a specific destination.
A route lookup is not a reachability test and a metric draft changes no route.
