# Time & locale

In **System → Clock**, choose **Observe clock** for one read of the local Linux
host. This is a snapshot, not a ticking clock, a history or a change to the host.

Compare **Host UTC** and **Local reading** to check how the time zone affects
display. **Collected** is the agent’s completion time; **Browser received** is
the browser's own clock after the response. Their difference includes delivery
time and is not an NTP measurement. A transient failure leaves the previous dates
on screen as an earlier result. Access denial or loss of agent support clears it.

## Reading the evidence

- **Reported unsynchronized** is `timedate1.NTPSynchronized=false`. Investigate
  the source before trusting timestamp order. It does not quantify the error.
  `CanNTP` reports availability and `NTP` reports enablement, not synchronization.
  The separate Linux kernel query (`ntp_gettimex`, where supported) reports
  clock state, not independent verification of accuracy. Its error state can
  mean unsynchronized **or** a clock error. A normal state alone proves neither
  which service is responsible nor that a reference is reachable.
- Check readable `systemd1` unit states for timesyncd, chrony/chronyd and
  ntp/ntpd/ntpsec. These names can be aliases. A missing row does not establish
  that a service is stopped or uninstalled. No clock daemon is started to
  obtain these readings. The system bus may have no running `timedate1`
  provider even when synchronization works.
- `timesync1` supplies separate server-list counts and whether it names a
  server. Counts include only readable lists; zero is distinct from unknown.
  A name match means that the reported name appears verbatim in that list.
  Multiple lists can match. Neither configuration nor a selected name proves
  a successful exchange.
  Server names, addresses and reference IDs are withheld. Unknown list counts
  and local deadline interruptions are distinct from an empty list.
- The **sample offset** is an estimate from one usable timesyncd NTP message:
  `((server receive − host send) + (server send − host receive)) / 2`.
  Positive means the server was ahead. The timestamps have microsecond
  resolution; the display uses milliseconds. It is not a measurement of
  current drift or a guarantee about the currently selected server. Check
  the receive time and sample age against the host reading; a clock step can
  distort age. Ignored, unsynchronized, malformed and implausible samples
  (including exchanges over a minute or offsets over a day) have no offset.
  A server alarm, stratum zero or an ignored message describes the exchange,
  not the local synchronization state.
  Other clients’ peers and offsets are not inferred from timesyncd.
- Local time uses the host's `/etc/localtime` rules, not browser or process
  preferences. A copied zone file need not identify the zone. RTC is the raw
  `rtc0/since_epoch` civil reading, separate from `/etc/adjtime` mode. Missing
  exposure does not prove that no physical clock exists. Locale and keyboard
  values are simple defaults from `/etc/locale.conf`, `/etc/default/locale`,
  `/etc/vconsole.conf` and `/etc/default/keyboard`, not effective session
  settings. Conflicting files remain separate. No shell expressions are run.

Readings are sequential, not atomic. A partial result keeps usable evidence
when optional files, kernel APIs, `/usr/bin/busctl` or individual local
D-Bus properties are unavailable. A missing value does not imply bad time.
The read does not contact time servers or use privileged clock controls.
