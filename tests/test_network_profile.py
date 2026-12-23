"""Synthetic bus → passive observation → stored evidence → authenticated comparison."""
from datetime import datetime, timedelta, timezone
import json

import pytest

from localplane.agent.providers import connectivity_nm as nm
from localplane.backend.app import classify_request
from localplane.backend.config import Settings
from localplane.protocol.diagnostic_policy import LoadedDiagnosticPolicy
from tests.conftest import AuthenticatedTestClient, create_authenticated_app
from tests.test_connectivity_providers import FakeNM, variant
from tests.test_connectivity_store_isolation import agent_answer, fixture_context

UUID = "11111111-2222-4333-8444-555555555555"
DEVICE = "pci/0000:01:00.0"
HOST = "host_" + "1" * 32


class Bus(FakeNM):
    revision = 22
    binding = "eth0"
    applied_uuid = UUID
    metric = -1
    device = 1
    multi = 0
    conflict = False

    def device_for_ip_interface(self, owner, name):
        return nm.ROOT + f"/Devices/{self.device}"

    def prop(self, owner, path, interface, name):
        if name == "Devices":
            return [self.device_for_ip_interface(owner, "eth0")]
        if name in ("Uuid", "Flags", "Unsaved", "VersionId"):
            return {"Uuid": UUID, "Flags": 0, "Unsaved": False, "VersionId": self.revision}[name]
        return super().prop(owner, path, interface, name)

    def settings(self, owner, path):
        common = {"dns-data": variant([]), "ignore-auto-dns": variant(False), "route-metric": variant(-1),
                  "route-data": variant([]), "address-data": variant([])}
        return {
            "connection": {"uuid": variant(UUID), "interface-name": variant(self.binding), "id": variant("LAN"),
                           "multi-connect": variant(self.multi)},
            "802-11-wireless-security": {"psk": variant("do-not-copy")},
            "ipv4": {**common, "method": variant("auto")},
            "ipv6": {**common, "method": variant("manual"), "gateway": variant("fe80::1"),
                     "address-data": variant([{"address": variant("2001:db8::4"), "prefix": variant(64)}])},
        }

    def applied(self, owner, path):
        raw = self.settings(owner, path)
        raw["connection"]["uuid"] = variant(self.applied_uuid)
        raw["ipv4"]["route-metric"] = variant(self.metric)
        if self.conflict:
            raw["ipv6"]["dns-search"] = variant(["~lab.example"])
        return raw, 9


@pytest.fixture
def rig(tmp_path, monkeypatch):
    yield from profile_store(tmp_path, monkeypatch)


def profile_store(tmp_path, monkeypatch):
    ctx, object_id, boot = fixture_context(tmp_path, device_path=DEVICE, host_id=HOST)
    monkeypatch.setattr("localplane.backend.app.load_diagnostic_policy", lambda: LoadedDiagnosticPolicy("missing", None))
    app = create_authenticated_app(Settings(tmp_path / "fixture.db", tmp_path / "unused", 1, 60, "WARNING", False), ctx.database)
    bus = Bus()
    now = datetime.now(timezone.utc).isoformat()
    ctx.ingestor.provider_readings.insert({
        "provider_observation_id": "owner", "sweep_id": "inventory", "host_id": HOST, "provider": "networkmanager",
        "source": "networkmanager.devices", "status": "ok", "method": "fixture", "provider_version": "1.46.0",
        "observed_at": now, "received_at": now,
        "records": [{"device": "eth0", "state": "connected", "external": False, "connection_uuid": UUID}],
    })
    base = f"/api/v1/network/interfaces/{object_id}/connectivity"
    calls = []

    def observe(index):
        calls.append(index)
        answer = agent_answer(boot, host_id=HOST)
        obs = answer["observation"]
        obs["identity"]["device_path"] = DEVICE
        obs["sections"]["kernel"]["value"]["addresses"] = [{"address": "192.0.2.9", "prefix": 24}]
        reading = nm.observe("eth0", lambda: bus)
        for key in ("profile", "applied"):
            section = obs["sections"][key]
            section["value"] = reading[key]
            section["evidence"].update(status=reading.get(key + "_status", reading["status"]),
                                       provider_version=reading["version"], observed_at=obs["started_at"])
        if reading["profile"]:
            reading["profile"]["device_ifindex"] = index
        return answer

    try:
        with AuthenticatedTestClient(app) as client:
            monkeypatch.setattr(app.state.context.client, "observe_connectivity", observe)
            yield client, base, bus, ctx.database, calls
    finally:
        ctx.database.close()


def refresh(client, base):
    response = client.post(base + "/observations/refresh")
    assert response.status_code == 200 and "do-not-copy" not in response.text
    return response.json()


def test_observation_to_preview_and_stale_device(rig):
    client, base, bus, db, calls = rig
    path = base + "/profile/preview"
    assert classify_request("POST", path) == "read"
    data = refresh(client, base)
    assert data["profile_blocker"] is None
    editor = data["profile_editor"]
    assert editor == client.get(base).json()["profile_editor"]
    assert data["profile"]["value"]["version"] == "22" and data["applied"]["value"]["version"] == "9"
    assert editor["families"][0]["saved"]["addresses"] == []
    assert "192.0.2.9" not in json.dumps(editor)
    body = {"family": "ipv4", "digest": editor["digest"], "changes": {
        "method": "manual", "addresses": ["192.0.2.4/24"], "gateway": "192.0.2.1",
        "dns_servers": ["192.0.2.53"], "ignore_auto_dns": True, "route_metric": 0,
        "routes": [{"destination": "198.51.100.0/24", "gateway": "192.0.2.2", "metric": 30}],
    }}
    writes = db.query_one("SELECT total_changes() AS n")["n"]
    response = client.post(path, json=body)
    assert response.status_code == 200
    plan = response.json()
    assert plan["execution"] == "unavailable" and plan["impacts"]
    assert plan["before"]["method"] == "auto" and plan["before"]["gateway"] is None
    assert set(plan["changed"]) == set(body["changes"]) and plan["after"] == body["changes"]
    assert client.post(path, json=body | {"changes": {"dns_servers": []}}).status_code == 422
    explicit = client.post(path, json=body | {"changes": {"ignore_auto_dns": True}}).json()
    assert explicit["changed"] == ["ignore_auto_dns"] and explicit["after"]["dns_servers"] == []
    v6 = client.post(path, json=body | {"family": "ipv6", "changes": {
        "method": "dhcp", "addresses": [], "gateway": "", "route_metric": -1,
        "dns_servers": ["2001:0db8::53"], "routes": [{"destination": "2001:db8:1::/64", "gateway": "fe80::1"}],
    }}).json()
    assert v6["after"]["dns_servers"] == ["2001:db8::53"] and "route_metric" not in v6["changed"]
    assert v6["before"]["addresses"] == ["2001:db8::4/64"]
    assert calls == [2] and db.query_one("SELECT total_changes() AS n")["n"] == writes
    bus.device += 1
    assert refresh(client, base)["profile_editor"]["digest"] != body["digest"]
    stale = client.post(path, json=body)
    assert stale.status_code == 409 and stale.json()["error"]["code"] == "stale_profile_evidence"
    assert calls == [2, 2]


def test_closed_family_and_gateway_validation(rig):
    client, base, *_ = rig
    digest = refresh(client, base)["profile_editor"]["digest"]
    path = base + "/profile/preview"
    manual = {"method": "manual", "addresses": ["192.0.2.4/24"]}
    for fields in [
        {"method": "dhcp"}, {"method": "manual"}, {"addresses": ["192.0.2.1"]},
        {"addresses": ["2001:db8::1/64"]}, {"addresses": ["192.0.2.255/24"]},
        {"addresses": ["192.0.2.1/33"]}, {"dns_servers": ["test.example"]},
        {"route_metric": True}, {"route_metric": -2}, {"route_metric": 2**32},
        {"routes": [{"destination": "192.0.2.4/24"}]}, {"routes": [{"destination": "192.0.2.0/24", "table": 33}]},
        {"settings": {}}, {"command": "none"}, {"dns_servers": ["192.0.2.1", "192.0.2.1"]},
        *(manual | {"gateway": value} for value in ("192.0.2.4", "192.0.2.255", "198.51.100.1", "fe80::1", "192.0.2.1%eth1")),
    ]:
        assert client.post(path, json={"digest": digest, "family": "ipv4", "changes": fields}).status_code == 422
    for fields in [{"addresses": ["::/64"]}, {"addresses": ["2001:db8::2/129"]}, {"gateway": "fe80::1%eth1"},
                   {"dns_servers": ["::ffff:192.0.2.1"]}, {"gateway": "2001:db8:2::1"}]:
        assert client.post(path, json={"digest": digest, "family": "ipv6", "changes": fields}).status_code == 422


def test_conflicting_or_missing_revision_binding_or_ownership(rig):
    client, base, bus, db, _ = rig
    for attr, value in [("metric", 100), ("binding", "eth1"), ("revision", None), ("applied_uuid", None),
                        ("multi", 2), ("multi", 3), ("conflict", True)]:
        old = getattr(bus, attr)
        setattr(bus, attr, value)
        assert refresh(client, base)["profile_editor"] is None
        setattr(bus, attr, old)
    refresh(client, base)
    for timestamp in (datetime.now().isoformat(), (datetime.now(timezone.utc) - timedelta(minutes=2)).isoformat(),
                      (datetime.now(timezone.utc) + timedelta(minutes=2)).isoformat()):
        db.execute("UPDATE provider_observations SET observed_at=? WHERE provider_observation_id='owner'", (timestamp,))
        assert client.get(base).json()["profile_editor"] is None
    now = datetime.now(timezone(timedelta(hours=5))).isoformat()
    db.execute("UPDATE provider_observations SET observed_at=? WHERE provider_observation_id='owner'", (now,))
    assert client.get(base).json()["profile_editor"]
    db.execute("UPDATE provider_observations SET records=replace(records,?,?) WHERE provider_observation_id='owner'", (UUID, "different"))
    assert "ownership" in client.get(base).json()["profile_blocker"]


def test_shared_profile_not_a_single_device_target(rig):
    client, base, _, db, _ = rig
    records = [{"device": name, "state": "connected", "connection_uuid": UUID, "external": False}
               for name in ("eth0", "eth1")]
    db.execute("UPDATE provider_observations SET records=? WHERE provider_observation_id='owner'", (json.dumps(records),))
    data = refresh(client, base)
    assert not data["profile_editor"] and "ownership" in data["profile_blocker"]


def test_equivalent_ipv6_dns_is_not_an_edit(rig, monkeypatch):
    client, base, bus, *_ = rig
    original = bus.settings
    def settings(*args):
        raw = original(*args)
        raw["ipv6"]["dns-data"] = variant(["2001:0db8::53"])
        return raw
    monkeypatch.setattr(bus, "settings", settings)
    digest = refresh(client, base)["profile_editor"]["digest"]
    def post(changes):
        return client.post(base + "/profile/preview", json={"digest": digest, "family": "ipv6", "changes": changes})
    assert post({}).status_code == post({"dns_servers": ["2001:db8::53"]}).status_code == 422
    result = post({"route_metric": 40}).json()
    assert result["changed"] == ["route_metric"] and result["after"]["dns_servers"] == ["2001:0db8::53"]


def test_static_subnet_can_establish_a_previously_automatic_next_hop(rig, monkeypatch):
    client, base, bus, *_ = rig
    original = bus.settings
    def settings(*args):
        raw = original(*args)
        raw["ipv4"]["route-data"] = variant([{
            "dest": variant("198.51.100.0"), "prefix": variant(24), "next-hop": variant("192.0.2.1"),
        }])
        return raw
    monkeypatch.setattr(bus, "settings", settings)
    digest = refresh(client, base)["profile_editor"]["digest"]
    def propose(address):
        return client.post(base + "/profile/preview", json={"digest": digest, "family": "ipv4", "changes": {
            "method": "manual", "addresses": [address], "gateway": "192.0.2.1", "route_metric": 100,
            "ignore_auto_dns": True, "dns_servers": ["192.0.2.53"],
        }})
    assert propose("203.0.113.4/24").status_code == 422
    plan = propose("192.0.2.4/24").json()
    assert plan["before"]["method"] == "auto" and plan["before"]["addresses"] == []
    assert plan["before"]["routes"] == plan["after"]["routes"]
    assert set(plan["changed"]) == {"method", "addresses", "gateway", "route_metric", "ignore_auto_dns", "dns_servers"}


def test_saved_revision_race_and_extended_entries():
    class Race(Bus):
        def settings(self, *args):
            self.revision += 1
            return super().settings(*args)
    assert nm.observe("eth0", Race)["status"] == "changed"
    raw = Bus().settings(None, None)
    raw["ipv4"]["route-data"] = variant([{"dest": variant("192.0.2.0"), "prefix": variant(24), "onlink": variant(True)}])
    assert not nm._settings_view(raw)[1]["ip_settings"][0]["simple_routes"]
