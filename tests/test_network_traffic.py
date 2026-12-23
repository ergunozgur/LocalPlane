"""Traffic history is an authenticated projection of existing SQLite rows only."""

import pytest
from fastapi.testclient import TestClient

from localplane.backend.config import Settings
from localplane.backend.db.database import open_database
from tests.conftest import TEST_AUTHORIZATION, create_authenticated_app

URL = "/api/v1/network/traffic"


@pytest.fixture
def store(tmp_path, monkeypatch):
    settings = Settings(tmp_path / "test.db", tmp_path / "unused.sock", 1, 60, "WARNING", False)
    db = open_database(settings.database_path)
    clock = ["2026-01-01T00:00:00Z"]
    monkeypatch.setattr("localplane.backend.ingest._now", lambda: clock[0])
    with TestClient(create_authenticated_app(settings, db)) as client:
        ingest = client.app.state.context.ingestor
        for i in ("other", "local"):
            clock[0] = f"2026-01-01T00:00:0{int(i == 'local')}Z"
            ingest.ingest_handshake({
                "host": {"host_id": i, "identity_basis": "test", "identity_confidence": "high"},
                "agent": {"agent_instance_id": i, "agent_version": "1", "started_at": clock[0],
                          "transport": "test", "process_isolated": False, "privilege": "unprivileged"},
            })

        def save(t, *, host="local", rx=10, tx=20, absent=False, scope="inventory",
                 status="ok", received=None, other_links=(), **facts):
            at = f"2026-01-01T00:00:{t:02d}.000001Z"
            clock[0] = received or at
            return ingest.ingest_network_sweep({
                "host_id": host, "agent_instance_id": host,
                "observation": {
                    "capability": "network.observe", "provider": "linux.network",
                    "provider_version": "1", "started_at": at, "completed_at": at,
                    "status": status, "scope": scope, "interfaces": [] if absent else [{
                        "method": "sysfs", "fidelity": "complete", "observed_at": at,
                        "facts": {
                            "name": "eth0", "kind": "ethernet", "is_physical": True,
                            "ifindex": 3, "mac_address": "02:00:00:00:00:01",
                            "mac_is_permanent": True, "operstate": "up", "carrier": True,
                            "statistics": {"rx_bytes": rx, "tx_bytes": tx}, **facts,
                        },
                        "evidence": {"not": "returned"},
                    }, *other_links],
                },
            })

        yield db, client, save
    db.close()


def test_stored_tail_is_scoped_bounded_and_read_only(store, monkeypatch):
    db, client, save = store
    assert client.get(URL).status_code == 401
    client.headers.update(TEST_AUTHORIZATION)
    for limit in ("0", "25", "many"):
        assert client.get(URL, params={"limit": limit}).status_code == 422
    assert client.get(URL).json()["sweeps"] == []
    save(2, host="other", rx=1234)
    first = save(3, rx=0, tx=None)
    second = save(4, name="renamed", rx=2**53 + 1, tx=False, carrier=False)
    tail = client.get(URL + "?limit=1").json()
    assert tail["limited"] and len(tail["sweeps"]) == 1
    previous = db.query
    queries = []

    def count(sql, params=()):
        queries.append(sql)
        return previous(sql, params)

    monkeypatch.setattr(db, "query", count)
    body = client.get(URL).json()
    assert len(queries) <= 3
    assert body["host_id"] == "local" and not body["limited"]
    assert [s["sweep_id"] for s in body["sweeps"]] == [first.sweep_id, second.sweep_id]
    a, b = [s["readings"][0] for s in body["sweeps"]]
    assert set(a) == {"object_id", "observation_id", "observed_at", "rx_bytes", "tx_bytes",
                      "carrier", "operstate", "comparable_to_previous"}
    assert a["object_id"] == b["object_id"] and a["observation_id"] != b["observation_id"]
    assert a["rx_bytes"] == 0 and a["tx_bytes"] is None
    assert b["rx_bytes"] is None and b["tx_bytes"] is None
    assert a["carrier"] and b["carrier"] is False
    assert a["observed_at"] == "2026-01-01T00:00:03.000001Z"
    assert db.query_one("SELECT COUNT(*) AS n FROM observations")["n"] == 3


@pytest.mark.parametrize("interrupt", [
    {"scope": "targeted"}, {"absent": True}, {"status": "partial"}, {"ifindex": 4},
    {"is_physical": False}, {"received": "2026-01-01T00:00:02Z"},
])
def test_no_bridge_over_interruption(store, interrupt):
    _, client, save = store
    save(2)
    save(3, **interrupt)
    save(4)
    save(5, rx=11, name="lan0")
    sweeps = client.get(URL, headers=TEST_AUTHORIZATION).json()["sweeps"]
    assert [s["readings"][0]["comparable_to_previous"] for s in sweeps[2:]] == [False, True]


@pytest.mark.parametrize("placeholder", ["00:00:00:00:00:00", "FF:FF:FF:FF:FF:FF"])
def test_unrelated_placeholder_links_do_not_interrupt_physical_samples(store, placeholder):
    _, client, save = store
    for t in (2, 3):
        extra = [
            {"method": "sysfs", "fidelity": "complete", "observed_at": f"2026-01-01T00:00:0{t}.000001Z",
             "facts": {"name": f"tun{i}", "ifindex": i, "mac_address": placeholder,
                       "mac_is_permanent": True, "is_physical": False}, "evidence": {}}
            for i in (4, 5)
        ]
        save(t, rx=t, other_links=extra)
    sweeps = client.get(URL, headers=TEST_AUTHORIZATION).json()["sweeps"]
    assert all(s["complete_inventory"] for s in sweeps)
    assert len(sweeps[1]["readings"]) == 3
    for reading in sweeps[1]["readings"]:
        assert reading["comparable_to_previous"] is (reading["rx_bytes"] == 3)


def test_stopped_counters_and_mtu_changes_preserve_link_evidence_within_budget(store, monkeypatch):
    _, client, save = store
    client.headers.update(TEST_AUTHORIZATION)
    save(2)
    before = save(3, mtu=1500)
    after = save(4, mtu=1400, carrier=False, operstate="down")
    monkeypatch.setattr("localplane.backend.api.traffic.MAX_ROWS", 2)
    body = client.get(URL).json()
    assert body["limited"]
    assert [s["sweep_id"] for s in body["sweeps"]] == [before.sweep_id, after.sweep_id]
    a, b = [s["readings"][0] for s in body["sweeps"]]
    assert not a["comparable_to_previous"] and b["comparable_to_previous"]
    assert (a["rx_bytes"], a["tx_bytes"]) == (b["rx_bytes"], b["tx_bytes"])
    assert a["carrier"] and not b["carrier"] and b["operstate"] == "down"


def test_keeps_insertion_order_on_clock_reversal_and_breaks_both_directions_on_reset(store):
    _, client, save = store
    for t, rx in [(3, 5), (2, 6), (4, 8), (5, 0), (6, 1)]:
        save(t, rx=rx)
    sweeps = client.get(URL, headers=TEST_AUTHORIZATION).json()["sweeps"]
    assert [s["readings"][0]["comparable_to_previous"] for s in sweeps] == [
        False, False, True, False, True,
    ]


def test_name_only_and_oversized_records_never_supply_continuity(store):
    _, client, save = store
    for t in (2, 3, 4):
        save(t, mac_is_permanent=False, extra="x" * (33000 if t == 3 else 0))
    save(5, mac_is_permanent=False)
    sweeps = client.get(URL, headers=TEST_AUTHORIZATION).json()["sweeps"]
    assert not sweeps[1]["complete_inventory"] and not sweeps[1]["readings"]
    assert [s["readings"][0]["comparable_to_previous"] for s in sweeps[2:]] == [False, False]


def test_reset_of_an_unexportable_counter_breaks_the_other_direction(store):
    _, client, save = store
    save(2, rx=2**53 - 1)
    save(3, rx=2**53)
    save(4, rx=100, tx=30)
    sweeps = client.get(URL, headers=TEST_AUTHORIZATION).json()["sweeps"]
    a, b, c = [s["readings"][0] for s in sweeps]
    assert a["rx_bytes"] == 2**53 - 1
    assert b["rx_bytes"] is None and b["comparable_to_previous"]
    assert c["tx_bytes"] == 30 and not c["comparable_to_previous"]
