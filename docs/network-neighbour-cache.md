# Read the neighbour cache

In **Network → Neighbours**, choose an interface record and select **Read cache**.
Routes and DNS share the selection. Reading the cache does not send traffic to
neighbours. Use **Cache state** to filter the returned rows without another read.
Switching interfaces, leaving the view or starting another read clears the result.

The read requires a current, complete interface inventory. Use **Observe network**
to refresh that separate inventory after a device change or agent restart. Only
physical Ethernet, Wi-Fi and cellular links with a verifiable device path are
eligible. The agent checks the selected kernel link against its inventory before
and after reading. If Linux or iproute2 cannot report the physical parent, the
read is unsupported. A refused, failed or oversized read shows no earlier rows.
The limit is 1,024 entries and 1 MiB of cache output.

The timestamp marks the start of the read. The three ages are the kernel’s
`used`, `confirmed` and `updated` counters in elapsed seconds at collection,
not a running clock or a first-seen date. Unknown is not zero. `STALE` is
cached information, `INCOMPLETE` means resolution was pending and `FAILED`
records a failed resolution. `PERMANENT` describes the entry, not a connected
device. Even `REACHABLE` is a reported cache state, not a new reachability test.
Repeated addresses are shown separately; neither an address nor its reported
link address establishes presence or ownership.
