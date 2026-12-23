"""Closed wire contract for a single on-demand clock observation."""

from datetime import datetime
from typing import Annotated, Literal, Self

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator


def _calendar(value: str) -> str:
    datetime.fromisoformat(value)
    return value


_DATE_TIME = r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}"
_UTC = Annotated[str, Field(max_length=32, pattern=_DATE_TIME + r"(\.[0-9]{6})?\+00:00$"),
                 AfterValidator(_calendar)]
_Local = Annotated[str, Field(max_length=28, pattern=_DATE_TIME + r"[+-]([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$"),
                   AfterValidator(_calendar)]
_Locale = Annotated[str, Field(max_length=36, pattern=(
    r"^(C|POSIX|[a-z]{2,3}(_[A-Z]{2})?)(\.[A-Za-z0-9-]{1,12})?(@[a-z]{1,12})?$"
))]


class _Closed(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class ClockConfig(_Closed):
    locale_conf: _Locale | None
    default_locale: _Locale | None
    keymap: Annotated[str, Field(max_length=32, pattern=r"^[a-z][a-z0-9_-]*$")] | None
    layout: Annotated[str, Field(max_length=19, pattern=r"^[a-z]{2,4}(,[a-z]{2,4}){0,3}$")] | None


class ClockRTC(_Closed):
    status: Literal["read", "not_exposed", "denied", "unavailable"]
    reading: Annotated[str, Field(max_length=19, pattern=_DATE_TIME + "$"), AfterValidator(_calendar)] | None
    mode: Literal["UTC", "LOCAL"] | None

    @model_validator(mode="after")
    def check_reading(self) -> Self:
        if (self.status == "read") != (self.reading is not None):
            raise ValueError("RTC status disagrees with reading")
        return self


class ClockService(_Closed):
    unit: Literal["systemd-timesyncd", "chronyd", "chrony", "ntpd", "ntp", "ntpsec"]
    state: Literal["active", "inactive", "failed", "activating", "deactivating",
                   "reloading", "maintenance", "refreshing"]


class ClockServerList(_Closed):
    list: Literal["SystemNTPServers", "LinkNTPServers", "RuntimeNTPServers", "FallbackNTPServers"]
    count: int = Field(ge=0, le=128)
    matches_name: bool | None


class ClockSample(_Closed):
    received_at: _UTC
    server_minus_host_ns: int = Field(ge=-86_400_000_000_000, le=86_400_000_000_000, multiple_of=500)
    stratum: int = Field(ge=1, le=15)


class ClockSync(_Closed):
    can_ntp: bool | None
    ntp: bool | None
    synchronized: bool | None
    kernel: Literal["ok", "insert", "delete", "leap", "wait", "error"] | None
    services: list[ClockService] = Field(max_length=6)
    timesyncd_lists: list[ClockServerList] = Field(max_length=4)
    server_named: bool | None
    timed_out: bool
    sample_status: Literal["usable", "unavailable", "server_alarm", "stratum_zero", "ignored", "invalid"]
    sample: ClockSample | None

    @model_validator(mode="after")
    def check_evidence(self) -> Self:
        if (self.sample_status == "usable") != (self.sample is not None):
            raise ValueError("Sample status disagrees with offset evidence")
        if (len({s.unit for s in self.services}) != len(self.services)
                or len({s.list for s in self.timesyncd_lists}) != len(self.timesyncd_lists)):
            raise ValueError("Duplicate clock evidence")
        for row in self.timesyncd_lists:
            if ((row.matches_name is not None) != (self.server_named is True)
                    or (row.matches_name and not row.count)):
                raise ValueError("Inconsistent server name match")
        return self


class ClockEvidence(_Closed):
    host_utc: _UTC
    local: _Local | None
    zone: Annotated[str, Field(max_length=64, pattern=(
        r"^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z][A-Za-z0-9_+-]*){0,3}$"
    ))] | None
    config: ClockConfig
    rtc: ClockRTC
    sync: ClockSync

    @model_validator(mode="after")
    def check_time(self) -> Self:
        if self.local and datetime.fromisoformat(self.local) != datetime.fromisoformat(
            self.host_utc
        ).replace(microsecond=0):
            raise ValueError("Local time differs from host sample")
        return self


class ClockReport(_Closed):
    observed_at: _UTC
    status: Literal["ok", "partial", "unavailable"]
    clock: ClockEvidence | None

    @model_validator(mode="after")
    def check_availability(self) -> Self:
        if (self.status == "unavailable") != (self.clock is None):
            raise ValueError("Clock outcome disagrees with evidence")
        if self.status == "ok" and self.clock:
            c = self.clock
            sync = c.sync
            if (not c.zone or not c.local or not c.rtc.reading or not c.rtc.mode
                    or not (c.config.locale_conf or c.config.default_locale)
                    or not (c.config.keymap or c.config.layout)
                    or sync.timed_out or len(sync.timesyncd_lists) != 4 or not sync.services
                    or None in (sync.sample, sync.synchronized, sync.ntp, sync.can_ntp,
                                sync.server_named, sync.kernel)):
                raise ValueError("Incomplete clock evidence")
        return self
