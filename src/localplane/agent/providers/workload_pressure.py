"""Fixed cgroup-v2 projections. Unknown counters are not measured zeros."""

import re


def number(text: str) -> str:
    if not re.fullmatch(r"0|[1-9][0-9]{0,19}", text) or int(text) >= 2**64:
        raise ValueError()
    return text


def limit(text: str) -> str:
    return text if text == "max" else number(text)


def quota(text: str) -> tuple[str, str]:
    maximum, period = text.split()
    if maximum == "0" or period == "0":
        raise ValueError()
    return limit(maximum), number(period)


def keyed(text: str, *fields: str) -> list:
    values = {}
    for line in text.splitlines():
        name, raw = line.split()
        if name in values:
            raise ValueError()
        values[name] = number(raw)
    return [values.get(name) for name in fields]


def stalls(resource: str, text: str) -> list:
    rows = {}
    for line in text.splitlines():
        match = re.fullmatch(
            r"(some|full) avg10=([0-9]{1,3}\.[0-9]{2}) avg60=([0-9]{1,3}\.[0-9]{2}) "
            r"avg300=([0-9]{1,3}\.[0-9]{2}) total=([0-9]+)", line,
        )
        if not match or match[1] in rows:
            raise ValueError()
        averages = [float(match[i]) for i in (2, 3, 4)]
        if max(averages) > 100:
            raise ValueError()
        rows[match[1]] = dict(resource=resource, scope=match[1], avg10=averages[0],
                              avg60=averages[1], avg300=averages[2], total_us=number(match[5]))
    return list(rows.values())


def project(read, levels: list[tuple[str, int]]) -> dict:
    """Only leaf pressure and the first 32 non-root levels of shared limits."""
    gaps = set()
    leaf = levels[-1][1]

    def field(name, parse=number, *, fd=leaf, gap=None, default=None):
        try:
            return parse(read(fd, name))
        except (OSError, ValueError):
            gaps.add(gap or name)
            return default

    def group(filename, *names):
        values = field(filename, lambda text: keyed(text, *names), default=[None] * len(names))
        if None in values:
            gaps.add(filename)
        return values

    limits = []
    if len(levels) > 32:
        gaps.add("ancestry")
    for path, fd in reversed(levels[-32:]):
        maximum, period = field("cpu.max", quota, fd=fd, gap="limits", default=(None, None))
        limits.append(dict(path=path, cpu_quota_us=maximum, cpu_period_us=period,
                           memory_high=field("memory.high", limit, fd=fd, gap="limits"),
                           memory_max=field("memory.max", limit, fd=fd, gap="limits"),
                           pids_max=field("pids.max", limit, fd=fd, gap="limits")))

    names = field("cgroup.controllers", str.split, gap="controllers")
    controllers = None if names is None else [
        name for name in ("cpu", "memory", "io", "pids") if name in names
    ]
    if not controllers or len(controllers) != 4:
        gaps.add("controllers")
    usage, periods, throttled, duration = group(
        "cpu.stat", "usage_usec", "nr_periods", "nr_throttled", "throttled_usec",
    )
    high, maximum, oom, killed = group("memory.events.local", "high", "max", "oom", "oom_kill")
    samples = []
    for resource in ("cpu", "memory", "io"):
        filename = f"{resource}.pressure"
        rows = field(filename, lambda text: stalls(resource, text), default=[])
        if len(rows) != 2:
            gaps.add(filename)
        samples.extend(rows)
    return dict(
        controllers=controllers, limits=limits, reached_visible_root=len(levels) <= 32,
        cpu_usage_us=usage, cpu_periods=periods, cpu_throttled_periods=throttled,
        cpu_throttled_us=duration, memory_current=field("memory.current"),
        memory_high_events=high, memory_max_events=maximum, oom_events=oom,
        oom_kill_events=killed, pids_current=field("pids.current"),
        pids_max_events=group("pids.events.local", "max")[0], stalls=samples, gaps=sorted(gaps),
    )
