"""Transient, closed radio contract. No provider payloads or free-form errors."""
from datetime import datetime
import ipaddress
from typing import Annotated, Literal

from pydantic import Field, StrictBool, StrictFloat, StrictInt, StrictStr, field_validator, model_validator

from localplane.backend.api.connectivity_schemas import AgentConnectivityIdentity
from localplane.backend.api.schemas import Model
from localplane.protocol.connectivity import radio_label, valid_mode_pair

Count = Annotated[StrictInt, Field(ge=0, le=4096)]
Percent = Annotated[StrictInt, Field(ge=0, le=100)]
Metric = Annotated[StrictFloat, Field(ge=-200, le=100, allow_inf_nan=False)]
Rate = Annotated[StrictInt, Field(gt=0, le=0xffffffff)]


class RadioRequest(Model):
    observation_id: StrictStr = Field(min_length=1, max_length=128)


class RadioDefaultRoute(Model):
    family: Literal["IPv4", "IPv6"]
    gateway: StrictStr | None
    table: Annotated[StrictStr, Field(pattern=r"^(main|default|local|[0-9]{1,10})$")] | None
    metric: Annotated[StrictInt, Field(ge=0, le=0xffffffff)] | None

    @field_validator("gateway")
    @classmethod
    def numeric(cls, value):
        if value is not None and ("%" in value or str(ipaddress.ip_address(value)) != value):
            raise ValueError("invalid gateway")
        return value


class RadioNetwork(Model):
    ipv4: Count | None = None
    ipv6: Count | None = None
    defaults4: Count | None = None
    defaults6: Count | None = None
    addresses: list[StrictStr] | None = Field(default=None, max_length=64)
    default_routes: list[RadioDefaultRoute] | None = Field(default=None, max_length=32)

    @field_validator("addresses")
    @classmethod
    def numeric(cls, values):
        if values and any("%" in v or str(ipaddress.ip_interface(v)) != v for v in values):
            raise ValueError("invalid address")
        return values


class RadioBearer(Model):
    connected: StrictBool | None
    suspended: StrictBool | None
    multiplexed: StrictBool | None


class RadioBearers(Model):
    matching: list[RadioBearer] = Field(max_length=8)
    other: Count
    unbound: Count
    unbound_disconnected: Count
    unknown_interface: Count

    @model_validator(mode="after")
    def bounded(self):
        if (self.unbound_disconnected > self.unbound
                or len(self.matching) + self.other + self.unbound + self.unknown_interface > 8):
            raise ValueError("invalid bearer counts")
        return self


class NrSignal(Model):
    rsrp: Metric | None = None
    rsrq: Metric | None = None
    snr: Metric | None = None


class LteSignal(NrSignal):
    rssi: Metric | None = None


class CellularMode(Model):
    allowed: StrictInt
    preferred: StrictInt

    @model_validator(mode="after")
    def valid(self):
        if not valid_mode_pair(self.allowed, self.preferred):
            raise ValueError("invalid radio mode pair")
        return self


FieldStatus = Literal["reported", "unknown", "denied", "unsupported"]


class CellularCapabilities(Model):
    modes: list[CellularMode] | None = Field(max_length=64)
    modes_status: FieldStatus
    current_mode: CellularMode | None
    current_mode_status: FieldStatus
    ip_families: list[Literal["IPv4", "IPv6", "IPv4v6"]] | None = Field(max_length=3)
    ip_families_status: FieldStatus
    nm_auto: Literal["available", "unknown", "unavailable", "unmanaged", "denied", "conflict"]

    @model_validator(mode="after")
    def consistent(self):
        for field in ("modes", "current_mode", "ip_families"):
            if (getattr(self, field) is not None) != (getattr(self, field + "_status") == "reported"):
                raise ValueError("capability status mismatch")
        return self


class CellularRadio(Model):
    model: StrictStr | None
    operator: StrictStr | None
    enabled: StrictBool | None
    sim_object: StrictBool | None
    lock: Literal["None required", "Secondary lock", "Unlock required"] | None
    registration: Literal["Idle", "Registered · home", "Searching", "Denied", "Registered · roaming",
                          "Home · SMS only", "Roaming · SMS only", "Emergency only",
                          "Home · CSFB not preferred", "Roaming · CSFB not preferred"] | None
    technologies: list[Literal["POTS", "GSM", "GSM compact", "GPRS", "EDGE", "UMTS", "HSDPA", "HSUPA",
                               "HSPA", "HSPA+", "1xRTT", "EVDO 0", "EVDO A", "EVDO B", "LTE", "5G NR",
                               "LTE Cat-M", "NB-IoT"]] | None = Field(min_length=1, max_length=18)
    quality: Percent | None
    recent: StrictBool | None
    lte: LteSignal | None
    nr5g: NrSignal | None
    capabilities: CellularCapabilities
    bearers: RadioBearers | None

    @field_validator("model", "operator")
    @classmethod
    def safe_label(cls, value):
        if radio_label(value) != value:
            raise ValueError("invalid radio label")
        return value


class WifiRadio(Model):
    enabled: StrictBool | None
    hardware_enabled: StrictBool | None
    wireless_capabilities: Annotated[StrictInt, Field(ge=0, le=0xffffffff)] | None = Field(
        default=None, description="NetworkManager NMDeviceWifiCapabilities flags for this device, if reported."
    )
    mode: Literal["Ad hoc", "Infrastructure", "Access point", "Mesh"] | None
    active_ap: StrictBool | None
    bitrate_kbps: Rate | None
    frequency_mhz: Rate | None
    strength: Percent | None


class RadioFacts(Model):
    cellular: CellularRadio | None = None
    wifi: WifiRadio | None = None
    network: RadioNetwork | None = None
    access_denied: StrictBool = False


class AgentRadio(RadioFacts):
    host_id: StrictStr
    agent_instance_id: StrictStr
    identity: AgentConnectivityIdentity
    status: Literal["observed", "partial", "absent", "denied", "unavailable"]


class RadioObservation(RadioFacts):
    object_id: str
    observation_id: str
    status: Literal["observed", "partial", "absent", "denied", "unavailable", "busy", "conflict", "stale", "unsupported"]
    read_at: datetime
    valid_for_seconds: float
