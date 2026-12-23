"""Closed transient neighbour cache contract. Ages are seconds at read time."""
from datetime import datetime
from typing import Annotated, Literal

from pydantic import Field, StrictInt, StrictStr, field_validator

from localplane.backend.api.connectivity_schemas import AgentConnectivityIdentity
from localplane.backend.api.schemas import Model
from localplane.protocol import connectivity as wire

Seconds = Annotated[StrictInt, Field(ge=0, le=0xffffffff)]


class NeighbourRequest(Model):
    observation_id: StrictStr = Field(min_length=1, max_length=128)


class Neighbour(Model):
    address: StrictStr = Field(max_length=45)
    link_address: Annotated[StrictStr, Field(pattern=f"^{wire.LINK_ADDRESS}$")] | None
    state: Literal["NONE", "INCOMPLETE", "REACHABLE", "STALE", "DELAY", "PROBE", "FAILED",
                   "NOARP", "PERMANENT", "UNKNOWN"]
    used: Seconds | None
    confirmed: Seconds | None
    updated: Seconds | None

    @field_validator("address")
    @classmethod
    def numeric(cls, address):
        return wire._address(address)


class AgentNeighbours(Model):
    host_id: StrictStr
    agent_instance_id: StrictStr
    identity: AgentConnectivityIdentity
    rows: list[Neighbour] = Field(max_length=wire.MAX_NEIGHBOURS)


class NeighbourObservation(Model):
    host_id: str
    object_id: str
    observation_id: str
    device: str
    read_at: datetime
    status: Literal["observed", "busy", "conflict", "denied", "unsupported", "unavailable", "stale"]
    rows: Annotated[list[Neighbour], Field(max_length=wire.MAX_NEIGHBOURS)] | None
