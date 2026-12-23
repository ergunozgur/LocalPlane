"""Closed response contract for a transient kernel snapshot."""

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


class _Record(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


_Counter = Annotated[int, Field(ge=0, lt=2**32)]
_Decimal = Annotated[str, Field(max_length=20, pattern=r"^(0|[1-9][0-9]{0,19})$")]
_Path = Annotated[str, Field(
    max_length=128,
    pattern=r"^(/etc/sysctl\.conf|/(etc|run|usr/local/lib|usr/lib|lib)/sysctl\.d(/[A-Za-z0-9_.+-]{1,91}\.conf)?)$",
)]
_Key = Literal[
    "net.ipv4.ip_forward", "net.ipv6.conf.all.forwarding",
    "net.ipv4.conf.all.rp_filter", "net.core.rmem_max", "net.core.somaxconn",
    "vm.swappiness", "vm.overcommit_memory", "fs.inotify.max_user_watches",
    "fs.file-max", "kernel.dmesg_restrict", "kernel.kptr_restrict",
]
_Flag = Literal["ro", "rw", "quiet", "debug", "nosmp", "noapic", "nomodeset", "rootwait"]
_Module = Literal["overlay", "bridge", "br_netfilter", "nf_tables", "wireguard", "kvm", "xfs"]


class KernelModules(_Record):
    count: int = Field(ge=0, le=262144)
    selected: list[_Module] = Field(max_length=7)

    @model_validator(mode="after")
    def consistent(self):
        if self.count < len(self.selected) or len(set(self.selected)) != len(self.selected):
            raise ValueError("inconsistent module sample")
        return self


class KernelFacts(_Record):
    release: str | None = Field(max_length=64, pattern=r"^[0-9][A-Za-z0-9._+~-]{0,63}$")
    build: str | None = Field(max_length=64, pattern=r"^#[A-Za-z0-9._+~:/(), -]{1,63}$")
    boot_flags: list[_Flag] | None = Field(max_length=8)
    modules: KernelModules | None
    entropy_bits: _Counter | None
    taint: _Counter | None
    reboot_marker: Literal["present", "not_seen", "unknown"]


class KernelSource(_Record):
    path: _Path
    state: Literal["dropin", "linked", "legacy", "masked", "shadowed", "unreadable", "limit"]


def _check_sources(sources: list[KernelSource]) -> None:
    # Equal basenames are listed highest priority first, including masks.
    directories = ("/etc", "/run", "/usr/local/lib", "/usr/lib", "/lib")
    seen = {}
    for source in sources:
        if source.path == "/etc/sysctl.conf":
            if source.state not in ("legacy", "masked", "unreadable", "limit"):
                raise ValueError("invalid legacy source")
            continue
        if source.path.endswith("/sysctl.d"):
            if source.state not in ("unreadable", "limit"):
                raise ValueError("directory is not an assignment source")
            continue
        directory, name = source.path.split("/sysctl.d/")
        rank = directories.index(directory)
        if (source.state == "legacy" or (source.state == "linked" and rank != 0)
                or (source.state == "shadowed") != (name in seen)
                or rank <= seen.get(name, -1)):
            raise ValueError("inconsistent drop-in precedence")
        seen[name] = rank


class KernelOrigin(_Record):
    path: _Path
    line: int = Field(ge=1, le=65536)
    kind: Literal["exact", "optional", "invalid", "pattern", "exclusion"]
    value: _Decimal | None

    @model_validator(mode="after")
    def scalar(self):
        if (self.kind in ("exact", "optional")) != (self.value is not None):
            raise ValueError("expected only scalar declaration values")
        return self


class KernelParameter(_Record):
    key: _Key
    live: _Decimal | None
    origins: list[KernelOrigin] = Field(max_length=16)
    comparison: Literal[
        "match", "different", "missing", "ambiguous", "runtime", "generated", "changed", "incomplete",
    ]

    @model_validator(mode="after")
    def evidence(self):
        order = [(o.path == "/etc/sysctl.conf", o.path.rsplit("/", 1)[-1], o.line)
                 for o in self.origins]
        if order != sorted(set(order)):
            raise ValueError("origins must follow filename and line order")
        if self.comparison not in ("changed", "incomplete"):
            if (self.live is None) != (self.comparison == "missing"):
                raise ValueError("inconsistent live reading")
            if self.live is not None and (not self.origins) != (self.comparison == "runtime"):
                raise ValueError("inconsistent declaration evidence")
        return self


class KernelReport(_Record):
    """Agent snapshot vs systemd sysctl.d file order; actual loader and writers unknown."""

    observed_at: str = Field(max_length=25, pattern=r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$")
    status: Literal["complete", "partial", "unavailable"]
    kernel: KernelFacts
    coverage: Literal["complete", "incomplete", "changed"]
    sources: list[KernelSource] = Field(max_length=102)
    rows: list[KernelParameter] = Field(min_length=11, max_length=11)

    @model_validator(mode="after")
    def coherent(self):
        datetime.fromisoformat(self.observed_at)
        if len({row.key for row in self.rows}) != len(self.rows):
            raise ValueError("repeated sysctl")
        states = {source.path: source.state for source in self.sources}
        if len(states) != len(self.sources):
            raise ValueError("duplicate source")
        _check_sources(self.sources)
        if self.coverage == "complete" and {"unreadable", "limit"}.intersection(states.values()):
            raise ValueError("incomplete source list")
        if self.status == "complete" and (self.coverage != "complete"
                                         or self.kernel.reboot_marker == "unknown"
                                         or None in self.kernel.model_dump().values()):
            raise ValueError("incomplete kernel evidence")
        for row in self.rows:
            if ((self.coverage == "changed" and row.comparison != "changed")
                    or (self.coverage == "incomplete" and row.comparison not in ("incomplete", "changed"))
                    or (self.coverage == "complete" and row.comparison == "incomplete")):
                raise ValueError("inconsistent source coverage")
            if any(states.get(item.path) not in ("dropin", "linked", "legacy", "unreadable")
                   for item in row.origins):
                raise ValueError("unknown or inactive origin")
            if self.status == "complete" and row.comparison not in ("match", "different", "runtime"):
                raise ValueError("unresolved sysctl")
            if row.comparison not in ("match", "different"):
                continue
            dropins = [item for item in row.origins if item.path != "/etc/sysctl.conf"]
            if (self.coverage != "complete" or row.live is None or not dropins
                    or dropins[-1].path.startswith("/run/")
                    or any(item.kind != "exact" or item.path.startswith("/lib/")
                           for item in row.origins)
                    or dropins[-1].value != row.origins[-1].value
                    or (row.live == dropins[-1].value) != (row.comparison == "match")):
                raise ValueError("unsupported comparison")
        return self
