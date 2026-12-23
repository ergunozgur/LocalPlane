"""Memory-only NetworkManager profile comparisons. No execution parameters."""
from typing import Annotated, Literal

from pydantic import AwareDatetime, Field, StrictBool, StrictInt, StrictStr

from localplane.backend.api.schemas import Model

Family = Literal["ipv4", "ipv6"]
Address = Annotated[StrictStr, Field(max_length=45)]
Prefix = Annotated[StrictStr, Field(max_length=49)]
Metric = Annotated[StrictInt, Field(ge=0, le=4294967295)]
Digest = Annotated[StrictStr, Field(pattern="^[0-9a-f]{64}$")]


class ProfileRoute(Model):
    destination: Prefix
    gateway: Address | None = None
    metric: Metric | None = None


class ProfileFields(Model):
    """Null in evidence means unknown; in a draft it means leave unchanged."""
    method: Literal["manual", "auto", "dhcp"] | None = None
    addresses: list[Prefix] | None = Field(default=None, max_length=128)
    gateway: Address | None = Field(default=None, description="Empty string explicitly removes a configured gateway.")
    ignore_auto_dns: StrictBool | None = None
    dns_servers: list[Address] | None = Field(default=None, max_length=128)
    route_metric: StrictInt | None = Field(default=None, ge=-1, le=4294967295)
    routes: list[ProfileRoute] | None = Field(default=None, max_length=128)


class ProfileFamily(Model):
    family: Family
    saved: ProfileFields
    addresses_editable: bool
    routes_editable: bool
    dns_editable: bool
    never_default: bool | None


class ProfileEditor(Model):
    digest: Digest
    observation_id: str
    expires_at: AwareDatetime
    families: list[ProfileFamily]


class ProfileDraft(Model):
    digest: Digest
    family: Family
    changes: ProfileFields


class ProfilePlan(Model):
    digest: Digest
    family: Family
    before: ProfileFields
    after: ProfileFields
    changed: list[Literal["method", "addresses", "gateway", "ignore_auto_dns", "dns_servers", "route_metric", "routes"]]
    impacts: list[str]
    expires_at: AwareDatetime
    execution: Literal["unavailable"]
