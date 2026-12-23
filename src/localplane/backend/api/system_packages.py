"""Closed response boundary for the disposable package observer."""

from datetime import datetime
from typing import Annotated, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

Count = Annotated[int, Field(ge=0, le=20000)]
Timestamp = Annotated[str, Field(
    max_length=25, pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\+00:00$",
)]
Version = Annotated[str, Field(
    min_length=1, max_length=128, pattern=r"^[0-9][a-zA-Z0-9.+:~-]*$",
)]
Issue = Literal["status", "status_records", "indexes", "index_records", "index_format",
                "input_limit", "index_corrupt", "lz4_unavailable"]


class PackageRow(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    name: str = Field(max_length=128, pattern=r"^[a-z0-9][a-z0-9+.-]+$")
    architecture: str = Field(max_length=32, pattern=r"^[a-z0-9][a-z0-9-]*$")
    installed: Version
    held: bool
    candidate: Version | None
    origin: Annotated[str, Field(
        max_length=65, pattern=r"^[a-z0-9][a-z0-9.-]{0,39}/[a-z0-9][a-z0-9.-]{0,23}$",
    )] | None
    comparison: Literal["newer", "same", "older", "unknown"]

    @model_validator(mode="after")
    def comparable(self) -> Self:
        if (self.candidate is None) != (self.comparison == "unknown"):
            raise ValueError("missing candidate or comparison")
        if self.candidate is None and self.origin is not None:
            raise ValueError("origin requires an index match")
        return self


class PackageReport(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    observed_at: Timestamp
    status: Literal["partial", "unavailable"]
    issues: list[Issue] = Field(max_length=8)
    advisories: Literal["unknown"]
    index_count: int = Field(ge=0, le=48)
    oldest_index_age_seconds: Annotated[int, Field(ge=0, le=253402300799)] | None
    unattended_interval_days: Annotated[int, Field(ge=0, le=999)] | None
    upgrade_stamp: Timestamp | None
    reboot_marker: Literal["present", "not_seen", "unknown"]
    installed_count: Count
    held_count: Count
    compared_count: Count
    available_count: Count
    truncated: bool
    rows: list[PackageRow] = Field(max_length=256)

    @field_validator("observed_at", "upgrade_stamp")
    @classmethod
    def valid_time(cls, value: str | None) -> str | None:
        if value is not None:
            datetime.fromisoformat(value)
        return value

    @model_validator(mode="after")
    def coverage(self) -> Self:
        if self.upgrade_stamp and self.upgrade_stamp > self.observed_at:
            raise ValueError("future stamp")
        if (self.status == "unavailable") != (self.installed_count == 0):
            raise ValueError("inconsistent status")
        if len(self.rows) != min(256, self.installed_count) or self.truncated != (
            self.installed_count > 256 or "input_limit" in self.issues
        ):
            raise ValueError("inconsistent bounds")
        if len({(r.name, r.architecture) for r in self.rows}) != len(self.rows):
            raise ValueError("duplicate identity")
        if not self.index_count and (self.oldest_index_age_seconds is not None or self.compared_count):
            raise ValueError("missing index")
        held = sum(r.held for r in self.rows)
        available = sum(not r.held and r.comparison == "newer" for r in self.rows)
        compared = sum(r.candidate is not None for r in self.rows)
        omitted = self.installed_count - len(self.rows)
        if (not compared <= self.compared_count <= compared + omitted
                or self.available_count - available > self.compared_count - compared
                or held > self.held_count or available > self.available_count
                or self.held_count - held + self.available_count - available > omitted):
            raise ValueError("inconsistent totals")
        return self
