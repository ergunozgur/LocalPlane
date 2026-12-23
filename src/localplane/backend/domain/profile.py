"""Closed NetworkManager transaction values. No settings dictionaries or credentials."""
from __future__ import annotations

from typing import Annotated, Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

Generation = Annotated[int, Field(gt=0, lt=2**64)]
Digest = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
IPv4 = Annotated[str, Field(pattern=r"^[0-9.]{7,15}$")]
WINDOW = 60


class Frozen(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", strict=True, revalidate_instances="always")


class Target(Frozen):
    host: str
    object_id: str
    agent: str
    boot: str
    namespace: str
    interface: str
    index: int = Field(gt=0)
    owner: str = Field(pattern=r"^:[0-9]+\.[0-9]+$")
    device: str = Field(pattern=r"^/org/freedesktop/NetworkManager/Devices/[1-9][0-9]*$")
    active: str = Field(pattern=r"^/org/freedesktop/NetworkManager/ActiveConnection/[1-9][0-9]*$")
    settings: str = Field(pattern=r"^/org/freedesktop/NetworkManager/Settings/[1-9][0-9]*$")
    uuid: str


class IPv4Settings(Frozen):
    method: Literal["auto", "manual"]
    address: Annotated[str, Field(pattern=r"^[0-9.]{7,15}/[0-9]{1,2}$")] | None
    gateway: IPv4 | None
    metric: int = Field(ge=-1, le=4294967295)
    manual_dns: bool
    dns: tuple[IPv4, ...] = Field(max_length=8)


class PlannedProfile(Frozen):
    target: Target
    checkpoint_seconds: Literal[60] = WINDOW
    digest: Digest
    expires_at: AwareDatetime
    revision: Generation
    generation: Generation
    before: IPv4Settings
    after: IPv4Settings

    @property
    def expected_after(self) -> str:
        return "saved and applied static IPv4"


class Checkpoint(Frozen):
    owner: str = Field(pattern=r"^:[0-9]+\.[0-9]+$")
    device: str = Field(pattern=r"^/org/freedesktop/NetworkManager/Devices/[1-9][0-9]*$")
    checkpoint: str = Field(pattern=r"^/org/freedesktop/NetworkManager/Checkpoint/[1-9][0-9]*$")
    seconds: int = Field(gt=0, le=WINDOW)
    created: AwareDatetime
    expires: AwareDatetime


class ProfileSample(Frozen):
    """A fresh, stable pair; unsupported associations must fail the read."""
    target: Target
    revision: Generation
    generation: Generation
    saved: IPv4Settings
    applied: IPv4Settings
    # Fingerprint of unaffected non-secret settings on BOTH layers.
    remainder: Digest
    observed_at: AwareDatetime


class Reading(ProfileSample):
    checkpoint: Checkpoint | None


class InspectedReading(Reading):
    """Private fingerprint for comparing independently acquired bindings."""
    binding_digest: Digest


class PendingReading(ProfileSample):
    """A device checkpoint exists, but this reader has no lease receipt."""
    checkpoint: Literal["present"]
    binding_digest: Digest
