"""In-process audit over synthetic saved evidence; no agent or provider."""

from datetime import datetime, timezone
from unittest.mock import Mock

import pytest

from localplane.backend.config import Settings
from localplane.backend.domain.identity import identify_systemd_unit
from localplane.protocol.diagnostic_policy import LoadedDiagnosticPolicy
from tests.conftest import AuthenticatedTestClient, create_authenticated_app


URL = "/api/v1/systemd/startup-audit"
OLD = "2001-01-01T00:00:00+00:00"


@pytest.fixture
def client(tmp_path, database, monkeypatch):
    monkeypatch.setattr("localplane.backend.app.load_diagnostic_policy",
                        lambda: LoadedDiagnosticPolicy("unsafe", None))
    settings = Settings(database.path, tmp_path / "private.sock", 1, 60, "WARNING", False)
    with AuthenticatedTestClient(create_authenticated_app(settings, database)) as client:
        context = client.app.state.context
        call = Mock(side_effect=AssertionError("unexpected agent call"))
        monkeypatch.setattr(context.client, "call", call)
        for host, seen in (("other", OLD), ("local", "2002-01-01T00:00:00+00:00")):
            context.ingestor.hosts.upsert(
                dict(host_id=host, identity_basis="test", identity_confidence="high"), seen
            )
        yield client
        call.assert_not_called()


def unit(name, state="disabled", active="active", sub="running", **extra):
    return dict(canonical_id=name, unit_type=name.split(".")[-1], load_state="loaded",
                unit_file_state=state, unit_file_preset="enabled", active_state=active,
                sub_state=sub, fragment_path="/private/file", **extra)


def save(client, *units, host="local", when=OLD, gaps=(), **changes):
    batch = dict(
        capability="systemd.units.observe", provider="systemd", provider_version="256",
        status="ok", started_at=when, completed_at=when,
        units=[dict(method="dbus", fidelity="partial" if gaps else "complete",
                    observed_at=when, facts=facts, gaps=list(gaps)) for facts in units],
    )
    return client.app.state.context.ingestor.ingest_systemd_sweep(
        {"host_id": host, "units": batch | changes}
    ).sweep_id


def test_comparisons_are_not_health_or_preset_and_no_refresh(client, database):
    save(client, unit("foreign.service"), host="other")
    save(client, unit("api.service"), unit("masked.service", "masked"),
         unit("batch.service", "enabled", "inactive", "dead",
              service=dict(type="oneshot", result="success", environment=["private"])),
         unit("bad.service", "enabled", "failed", "failed"),
         unit("retained.service", "enabled", "active", "exited"),
         unit("a.service", "enabled-runtime"), unit("b.service", "masked-runtime"),
         unit("c.service", "linked-runtime"), unit("d.service", "transient"),
         unit("ordinary.service", "enabled"), unit("off.service", "disabled", "inactive"),
         unit("worker.service", "static"), unit("future.service", "future-state"),
         unit("starting.service", "enabled", "activating"), unit("missing.service", None),
         unit("extra.socket"), unit("private/path.service"),
         gaps=["private"], issues=[{"message": "/private"}], status="partial")
    before = database.connection.total_changes
    response = client.get(URL)
    assert response.status_code == 200 and "private" not in response.text
    data = response.json()
    assert data["host_id"] == "local" and data["service_count"] == 15
    assert data["inventory"]["status"] == "partial" and data["inventory"]["issue_count"] == 1
    rows = {r["canonical_id"]: r for r in data["services"]}
    assert {name: r["comparison"] for name, r in rows.items()} == {
        "api.service": "active_disabled", "masked.service": "active_masked",
        "batch.service": "enabled_inactive", "bad.service": "enabled_failed",
        "retained.service": "enabled_exited", "worker.service": "unsupported",
        "future.service": "unknown", "starting.service": "unknown", "missing.service": "unknown",
        **{name + ".service": "runtime_only" for name in "abcd"},
    }
    assert rows["api.service"]["unit_file_preset"] == "enabled"
    assert rows["api.service"]["unit_file_state"] == "disabled"
    assert rows["batch.service"]["service_type"] == "oneshot"
    assert rows["batch.service"]["result"] == "success"
    assert rows["missing.service"]["unit_file_state"] is None
    assert rows["b.service"]["unit_file_state"] == "masked-runtime"
    assert rows["b.service"]["fidelity"] == "partial" and rows["b.service"]["gap_count"] == 1
    page = client.get(URL + "?limit=1").json()
    assert page["comparison_count"] == len(rows) and page["next_offset"] == 1
    assert page["services"][0]["canonical_id"] == "api.service"
    assert client.get(URL + "?offset=1&limit=1").json()["services"][0]["canonical_id"] == "masked.service"
    assert database.connection.total_changes == before


def test_triggers_require_resolved_unambiguous_inventory_ids(client):
    def edge(target, kind="Triggers"):
        return dict(kind=kind, group="activation", target_unit=target)

    save(client, unit("old.socket", sub="listening"))
    save(client, unit("task.service", "static", names=["alias.service", "shared.service"],
                      relationships=[edge("clock.timer", "TriggeredBy"), edge("old.socket", "TriggeredBy")]),
         unit("other.service", "enabled", names=["shared.service"]),
         unit("listen.socket", sub="listening", relationships=[edge("alias.service")]),
         unit("collision.socket", relationships=[edge("shared.service")]),
         unit("task.socket", sub="listening"), unit("clock.timer", sub="waiting"),
         unit("spent.timer", sub="elapsed", relationships=[edge("task.service")]))
    row = client.get(URL).json()["services"][0]
    assert row["trigger_count"] == 2
    assert [t["object_id"] for t in row["inventory_triggers"]] == [
        identify_systemd_unit("local", name).object_id for name in ("clock.timer", "listen.socket")
    ]
    assert all(t["freshness"] == "stale" for t in row["inventory_triggers"])
    save(client, unit("clock.timer", active="inactive", sub="dead"), scope="targeted")
    assert client.get(URL).json()["services"][0]["trigger_count"] == 1


def test_targeted_facts_do_not_define_membership_or_rejuvenate_inventory(client):
    save(client, unit("target.service"), scope="targeted")
    assert client.get(URL).json()["inventory"] is None
    inventory = save(client, unit("api.service", "enabled"))
    targeted = save(client, unit("api.service", "disabled"), scope="targeted",
                    when=datetime.now(timezone.utc).isoformat())
    data = client.get(URL).json()
    assert data["inventory"]["sweep_id"] == inventory
    assert data["inventory"]["freshness"] == "stale" and data["inventory"]["age_seconds"] > 60
    row, = data["services"]
    assert row["observation_sweep_id"] == targeted and row["freshness"] == "current"
    assert row["comparison"] == "active_disabled"
    save(client, status="failed", missing=["/private"])
    empty = client.get(URL).json()
    assert empty["inventory"]["status"] == "failed" and empty["inventory"]["missing_count"] == 1
    assert empty["services"] == []


def test_only_inventory_members_loaded_and_transient_survives_missing_state(client, monkeypatch):
    save(client, *(unit(f"old@{i}.service") for i in range(100)))
    objects = client.app.state.context.ingestor.objects
    decode = Mock(wraps=objects._to_record)
    monkeypatch.setattr(objects, "_to_record", decode)
    save(client, unit("task@night.service", None, transient=True))
    row, = client.get(URL).json()["services"]
    assert row["canonical_id"] == "task@night.service" and row["comparison"] == "runtime_only"
    assert row["unit_file_state"] is None and row["transient"] is True
    assert decode.call_count == 1
    save(client, status="failed")
    assert not client.get(URL).json()["services"] and decode.call_count == 1


def test_inventory_replaced_during_read_is_not_a_targeted_override(client, monkeypatch):
    save(client, unit("worker.service"))
    objects = client.app.state.context.ingestor.objects
    read = objects.sweep_members

    def interleaved(*args):
        save(client, unit("worker.service", "masked"))
        return read(*args)

    monkeypatch.setattr(objects, "sweep_members", interleaved)
    response = client.get(URL)
    assert response.status_code == 409 and response.json()["error"]["code"] == "inventory_changed"
    monkeypatch.setattr(objects, "sweep_members", read)
    assert client.get(URL).json()["services"][0]["comparison"] == "active_masked"


def test_auth_bounds_and_no_host_path(client, database):
    for query in ("limit=0", "limit=201", "offset=-1"):
        assert client.get(URL + "?" + query).status_code == 422
    database.execute("DELETE FROM hosts")
    result = client.get(URL)
    assert result.status_code == 404 and "private" not in result.text
    del client.headers["authorization"]
    assert client.get(URL).status_code == 401
