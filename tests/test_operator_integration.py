"""Real session routes, planning, decision and audit; synthetic provider transports."""

from datetime import datetime, timedelta, timezone

import pytest

from localplane.backend.config import Settings
from localplane.backend.domain.guard import GuardPhase, GuardReport
from localplane.backend.domain.systemd_lifecycle import SystemdServiceAction
from tests import test_guard_api
from tests.conftest import AuthenticatedTestClient, create_authenticated_app, nmcli_devices
from tests.test_guard_api import API, ENDPOINT, OPERATOR, sysfs, wired  # noqa: F401
from tests.test_operator_decision_api import _browser, _decision
from tests.test_systemd_write import TARGET, _restarted, _stopped, estate


@pytest.fixture
def external(wired_runner, wired):
    _browser(wired.client)
    wired.observe()
    wired.adopt()
    # An external manager appears after adoption. No change to Adopt or Revise.
    wired_runner.responses.update(nmcli_devices([
        ("eth0", "ethernet", "connected", "Wired eth0", "uuid-eth0"),
        ("eth1", "ethernet", "unavailable", "", ""),
    ]))
    wired.drift()
    return wired


@pytest.fixture
def wired_runner(monkeypatch):
    runner = test_guard_api._runner()
    monkeypatch.setattr(test_guard_api, "_runner", lambda: runner)
    return runner


def _apply(client, run):
    response = client.post(f"{API}/runs/{run['run_id']}/operator-apply", json=_decision(run))
    assert response.status_code == 200, response.text
    result = response.json()
    grant = result["confirmation"]
    assert grant["preview_id"] == run["preview"]["preview_id"]
    assert grant["preview_digest"] == run["preview"]["preview_digest"]
    assert grant["policy"] == "operator-choice/1" and grant["typed_statement"] is None
    assert grant["required_method"] == grant["method"] == "acknowledge"
    assert grant["consumed"] and result["preview"]["confirmation"]["satisfied"]
    change = result["change"]
    db = client.app.state.context.database
    row = db.query_one("SELECT * FROM changes WHERE change_id=?", (change["change_id"],))
    assert row["run_id"] == run["run_id"] and row["apply_attempt_id"] == grant["consumed_by_attempt_id"]
    assert any(e["event"] == "confirmation_consumed" and
               e["detail"]["confirmation_id"] == grant["confirmation_id"] and
               e["detail"]["attempt_id"] == row["apply_attempt_id"] for e in result["events"])
    return result


@pytest.mark.parametrize("apply", [False, True])
def test_external_manager_from_observed_to_plan(wired_runner, wired, apply):
    wired_runner.responses.update(nmcli_devices([
        ("eth0", "ethernet", "connected", "Wired eth0", "uuid-eth0"),
        ("eth1", "ethernet", "unavailable", "", ""),
    ]))
    client = _browser(wired.client)
    wired.observe()
    path = f"{API}/network/interfaces/{wired.object_id()}"
    url = path + "/operator-intent"
    detail = client.get(path).json()
    assert detail["ownership"]["adoption"]["reason"] == "externally_configured"
    assert client.post(path + "/adopt").status_code == 409
    decision = {"accept_outcomes": True, "observation_id": detail["observation"]["observation_id"]}
    adopt = decision | {"kind": "adopt", "expected_next_version": 1}
    assert client.post(f"{API}/network/interfaces/{wired.object_id('eth1')}/operator-intent",
                       json=adopt).status_code == 409
    response = client.post(url, json=adopt)
    assert response.status_code == 200, response.text
    first = response.json()["intent"]
    assert first["captured_from"]["observation_id"] == decision["observation_id"]
    assert client.post(url, json=adopt).status_code == 409
    version = {"expected_intent_id": first["intent_id"], "expected_version": 1}
    revision = version | {"fields": {"mtu": 1400}}
    assert client.post(path + "/intent/revise", json=revision).status_code == 409
    assert client.post(path + "/intent/adopt-runtime", json=version).status_code == 409
    revise = decision | revision | {"kind": "revise"}
    for fields in ({"mtu": 65537}, {"admin_up": 1}, {"mtu": True}, {"name": 1}, {}):
        assert client.post(url, json=revise | {"fields": fields}).status_code == 400
    for fields in ({"mtu": "1400"}, {"mtu": 1400.0}):
        assert client.post(url, json=revise | {"fields": fields}).status_code == 422
    result = client.post(url, json=revise).json()
    assert result["host_effect"] == "none" and result["kind"] == "revise"
    assert result["carried_forward"] == ["admin_up"]
    assert client.post(url, json=revise).status_code == 409
    current = result["intent"]
    assert current["version"] == 2 and current["supersedes"] == first["intent_id"]
    active = {"expected_intent_id": current["intent_id"], "expected_version": 2}
    release = active | {"kind": "release", "accept_outcomes": True}
    for bad in ({"expected_version": 1}, {"expected_intent_id": first["intent_id"]}):
        refused = client.post(url, json=release | bad)
        assert refused.status_code == 409 and refused.json()["error"]["code"] == "intent_revision_conflict"
    for bad in ({"expected_version": None}, {"expected_version": "2"}, {"expected_version": True}):
        assert client.post(url, json=release | bad).status_code == 422
    assert client.get(f"{API}/runs").json()["count"] == 0
    run = wired.plan()
    assert run["preview"]["why"]["intent_id"] == current["intent_id"]
    assert "externally_configured" in run["preview"]["how"]["blockers"]
    assert run["preview"]["what"]["desired"] == 1400
    assert not run["change_created"] and not wired.kernel.mutations and wired.mtu() == 1500
    if apply:
        assert _apply(client, run)["state"] == "guarded"
        assert wired.kernel.mutations == [(2, 1400)]
        assert client.post(url, json=release).json()["error"]["code"] == "object_write_locked"
        wired.timers.fire()
        return
    assert client.post(f"{API}/runs/{run['run_id']}/cancel").json()["state"] == "cancelled"
    runtime = decision | active | {"kind": "adopt_runtime"}
    third = client.post(url, json=runtime).json()["intent"]
    assert third["version"] == 3 and third["origin"] == "adopt_runtime"
    release.update(expected_intent_id=third["intent_id"], expected_version=3)
    assert client.post(url, json=release).json()["intent"]["active"] is False
    assert client.post(url, json=release).status_code == 409
    assert client.post(url, json=adopt).status_code == 409  # even after release
    history = client.get(path + "/intent/history").json()
    assert [i["origin"] for i in history["intents"]] == ["adopt_runtime", "revise", "adopt"]
    assert [t["transition"] for t in history["transitions"]] == ["release", "adopt"]
    assert not history["active_intent_id"] and not wired.kernel.mutations
    again = client.post(url, json=adopt | {"expected_next_version": 4}).json()["intent"]
    assert again["version"] == 4 and again["supersedes"] == third["intent_id"]
    assert not wired.kernel.mutations


def test_release_compares_under_lock_and_adoption_rejects_replaced_read(wired, monkeypatch):
    client = _browser(wired.client)
    wired.observe()
    path = f"{API}/network/interfaces/{wired.object_id()}"
    url = path + "/operator-intent"
    observation_id = client.get(path).json()["observation"]["observation_id"]
    wired.drift()
    body = {"kind": "adopt", "accept_outcomes": True, "observation_id": observation_id,
            "expected_next_version": 1}
    assert client.post(url, json=body).json()["error"]["code"] == "observation_changed"
    wired.adopt()
    first = client.get(path + "/intent").json()
    management = wired.app.state.context.management
    original = management.release

    def race(record, **kwargs):
        management.revise_intent(record, fields={"mtu": 1300}, expected_intent_id=first["intent_id"])
        return original(record, **kwargs)

    monkeypatch.setattr(management, "release", race)
    response = client.post(url, json={"kind": "release", "accept_outcomes": True,
                                      "expected_intent_id": first["intent_id"], "expected_version": 1})
    assert response.status_code == 409 and response.json()["error"]["code"] == "intent_revision_conflict"
    assert client.get(path + "/intent").json()["version"] == 2
    assert len(client.get(path + "/intent/history").json()["transitions"]) == 1
    assert not wired.kernel.mutations


def test_current_target_only_even_when_name_and_index_are_reused(wired, monkeypatch):
    client = _browser(wired.client)
    wired.observe()
    path = f"{API}/network/interfaces/{wired.object_id()}"
    url = path + "/operator-intent"
    detail = client.get(path).json()
    body = {"kind": "adopt", "accept_outcomes": True, "expected_next_version": 1,
            "observation_id": detail["observation"]["observation_id"]}
    with monkeypatch.context() as patch:
        patch.setattr(wired.app.state.context.management, "_freshness_ttl_s", 0.0)
        assert client.post(url, json=body).json()["error"]["code"] == "observation_stale"
    (wired.sysfs / "eth0" / "address").write_text("02:00:00:00:00:99\n")
    # A replacement does not inherit the original link's management path proof.
    assert client.post(f"{API}/network/observations/refresh").status_code == 200
    assert client.get(path).json()["observed_in_latest_sweep"] is False
    assert client.post(url, json=body).json()["error"]["code"] == "observation_changed"
    interfaces = client.get(f"{API}/network/interfaces").json()["interfaces"]
    new = next(row for row in interfaces if row["name"] == "eth0" and row["observed_in_latest_sweep"])
    replacement = f"{API}/network/interfaces/{new['object_id']}"
    assert replacement != path
    assert client.post(replacement + "/operator-intent", json=body).status_code == 409
    assert not client.get(path + "/intent/history").json()["intents"]
    assert not client.get(replacement + "/intent/history").json()["intents"]
    assert not wired.kernel.mutations


def test_targeted_reads_only_supersede_the_affected_interface(wired):
    client = _browser(wired.client)
    wired.observe()
    path = f"{API}/network/interfaces/{wired.object_id()}"
    observation = client.get(path).json()["observation"]["observation_id"]
    url = path + "/operator-intent"
    refresh = f"{API}/network/observations/refresh"
    assert client.post(refresh, params={"names": ["eth1"]}).status_code == 200
    adopted = client.post(url, json={"kind": "adopt", "accept_outcomes": True,
                                    "observation_id": observation, "expected_next_version": 1})
    first = adopted.json()["intent"]
    (wired.sysfs / "eth0" / "address").write_text("02:00:00:00:00:99\n")
    for name in ("eth0", "eth1"):
        assert client.post(refresh, params={"names": [name]}).status_code == 200
    revised = client.post(url, json={"kind": "revise", "accept_outcomes": True,
                                     "observation_id": observation, "expected_version": 1,
                                     "expected_intent_id": first["intent_id"], "fields": {"mtu": 1400}})
    assert revised.status_code == 409 and revised.json()["error"]["code"] == "observation_changed"
    assert client.get(path + "/intent").json()["version"] == 1
    assert not wired.kernel.mutations


def test_fresh_targeted_read_cannot_refresh_expired_inventory(wired):
    client = _browser(wired.client)
    wired.observe()
    path = f"{API}/network/interfaces/{wired.object_id()}"
    inventory = client.get(path).json()["observation"]["sweep_id"]
    db = wired.app.state.context.database
    db.execute("UPDATE observation_sweeps SET completed_at=? WHERE sweep_id=?",
               ((datetime.now(timezone.utc) - timedelta(hours=1)).isoformat(), inventory))
    assert client.post(f"{API}/network/observations/refresh", params={"names": ["eth0"]}).status_code == 200
    detail = client.get(path).json()
    assert detail["observed_in_latest_sweep"] and detail["observation"]["freshness"] == "current"
    assert detail["observation"]["sweep_id"] != inventory
    decision = {"kind": "adopt", "accept_outcomes": True, "expected_next_version": 1,
                "observation_id": detail["observation"]["observation_id"]}
    refused = client.post(path + "/operator-intent", json=decision)
    assert refused.status_code == 409 and refused.json()["error"]["code"] == "inventory_stale"
    assert not client.get(path + "/intent/history").json()["intents"]
    assert not wired.kernel.mutations


def test_expired_session_and_changed_or_missing_executor_leave_no_authority(external, monkeypatch):
    client = external.client
    run = external.plan()
    url = f"{API}/runs/{run['run_id']}/operator-apply"
    context = external.app.state.context
    with monkeypatch.context() as patch:
        patch.setattr(external.app.state.authentication.sessions, "_clock",
                      lambda: datetime.now(timezone.utc) + timedelta(hours=13))
        assert client.post(url, json=_decision(run)).status_code == 401
        for action in ("retry", "release"):
            assert client.post(f"{API}/changes/unknown/recovery/operator-{action}",
                               headers={"If-Recovery-Revision": "1"},
                               json={"expected_recovery_reason": "held", "accept_outcomes": True}).status_code == 401
    from tests.conftest import TEST_AUTHORIZATION
    assert client.post(f"{API}/session", headers=TEST_AUTHORIZATION).status_code == 200
    with monkeypatch.context() as patch:
        patch.delitem(context.changes._executors, run["operation"])
        refused = client.post(url, json=_decision(run))
        assert refused.json()["error"]["code"] == "execution_not_implemented"
    external.drift("1300")
    assert client.post(url, json=_decision(run)).json()["error"]["code"] == "preview_stale"
    assert not context.changes.confirmation_for(run["run_id"]) and not external.kernel.mutations


@pytest.mark.parametrize("expire", [False, True])
def test_management_link_decision_and_separate_keep(external, expire):
    client = external.client
    run = external.plan()
    p = run["preview"]
    assert p["how"]["eligibility"] == "blocked" and "externally_configured" in p["how"]["blockers"]
    assert p["guard"]["availability"] == "available"
    assert p["confirmation"]["method"] == "typed" and p["confirmation"]["satisfiable"]
    url = f"{API}/runs/{run['run_id']}"
    assert client.post(url + "/apply").status_code == 409
    assert client.post(url + "/operator-apply",
                       json=_decision(run) | {"preview_id": external.plan()["preview"]["preview_id"]}).status_code == 409
    assert _apply(client, run)["state"] == "guarded"
    assert client.get(url).json()["guard"]["phase"] == "armed"
    assert client.post(url + "/operator-apply", json=_decision(run)).status_code == 409
    assert external.kernel.mutations == [(2, 1500)]
    if expire:
        assert external.timers.fire() == 1
    kept = client.post(url + "/guard/keep", json={"acknowledge": True}).json()
    assert kept["state"] == ("rolled_back" if expire else "succeeded")
    assert kept["guard"]["phase"] == ("fired" if expire else "disarmed")
    assert external.mtu() == (1400 if expire else 1500)
    assert not external.timers.live


@pytest.mark.parametrize("terminal", ["fired", "disarmed"])
def test_observe_network_collects_only_exact_late_terminal_receipt(external, monkeypatch, terminal):
    client = external.client
    run = external.plan()
    url = f"{API}/runs/{run['run_id']}"
    service = external.app.state.context.changes
    executor = service._executor(external.app.state.context.runs.get(run["run_id"]))
    with monkeypatch.context() as patch:
        for method in ("guard_status", "disarm_guard"):
            patch.setattr(executor, method, lambda _: GuardReport(GuardPhase.UNREACHABLE))
        result = _apply(client, run)
    assert result["state"] == "failed" and result["change"]["mutation"]["outcome"] == "not_written"
    external.observe()
    assert service.lock_for(run["run_id"]) and external.timers.live
    if terminal == "disarmed":
        # The holder cancelled the timer but its original reply never arrived.
        assert executor.disarm_guard(result["guard"]["guard_id"]).phase == GuardPhase.DISARMED
        assert external.timers.fire() == 0
    else:
        assert external.timers.fire() == 1
    assert client.get(url).json()["guard"]["phase"] == "armed"  # GET stays a read
    transport = external.app.state.context.client
    status = transport.mtu_guard_status
    with monkeypatch.context() as patch:
        def unrelated(guard_id):
            receipt = status(guard_id)
            if terminal == "fired":
                receipt["guard"]["attempt_id"] = "different"
            else:
                receipt["guard"]["holder_id"] = None
            return receipt

        patch.setattr(transport, "mtu_guard_status", unrelated)
        external.observe()
        assert service.lock_for(run["run_id"])
    external.observe()
    external.observe()
    current = client.get(url).json()
    assert current["guard"]["phase"] == terminal and current["state"] == "failed"
    assert sum(e["event"] == "guard_settled" for e in current["events"]) == 1
    assert not service.lock_for(run["run_id"]) and not external.kernel.mutations
    assert _apply(client, external.plan())["state"] == "guarded"
    assert external.timers.fire() == 1 and external.timers.fire() == 0
    assert external.kernel.mutations == [(2, 1500), (2, 1400)]


def test_late_guard_receipt_does_not_clear_recovery_or_protect_retry(external, monkeypatch):
    client = external.client
    planned = external.plan()
    external.observe()  # equivalent reading, not the one published in the preview
    run = _apply(client, planned)
    checkpoint = run["checkpoint"]
    assert checkpoint["execution_correlation"]["observation_id"] != checkpoint["observation_id"]
    url = f"{API}/runs/{run['run_id']}"
    service = external.app.state.context.changes
    external.observe()
    assert client.get(url).json()["state"] == "guarded" and external.timers.live
    with monkeypatch.context() as patch:
        executor = service._executor(external.app.state.context.runs.get(run["run_id"]))
        patch.setattr(executor, "disarm_guard", lambda _: GuardReport(GuardPhase.UNREACHABLE))
        change = client.post(url + "/guard/keep", json={"acknowledge": True}).json()["change"]
    recovery = change["recovery"]
    assert recovery["reason"] == "guard_unreachable" and recovery["object_write_locked"]
    assert external.timers.fire() == 1
    base = f"{API}/changes/{change['change_id']}/recovery/operator-"
    body = {"expected_recovery_reason": recovery["reason"], "accept_outcomes": True}
    headers = {"If-Recovery-Revision": str(recovery["revision"])}
    transport = external.app.state.context.client
    status = transport.mtu_guard_status

    def conflicting(guard_id):
        receipt = status(guard_id)
        receipt["guard"]["mutation"]["attempt_id"] = "unrelated"
        return receipt

    with monkeypatch.context() as patch:
        patch.setattr(transport, "mtu_guard_status", conflicting)
        external.observe()
        assert not service.settle_interrupted_guards()
        for action in ("retry", "release"):
            refused = client.post(base + action, json=body, headers=headers)
            assert refused.json()["error"]["code"] == "recovery_executor_completion_unknown"
        assert not service.guards.for_run(run["run_id"]).settled
        assert not client.get(url).json()["change"]["recovery"]["attempts"]
    external.observe()
    current = client.get(url).json()
    assert current["guard"]["phase"] == "fired" and current["change"]["recovery"]["object_write_locked"]
    assert current["change"]["rollback"] == change["rollback"]
    response = client.post(base + "retry", json=body, headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["recovery"]["attempts"][0]["outcome"] == "verified"
    assert not external.timers.live and external.timers.fire() == 0
    assert external.kernel.mutations == [(2, 1500), (2, 1400), (2, 1500)]


@pytest.fixture
def services(estate, tmp_path, monkeypatch):
    settings = Settings(database_path=tmp_path / "store.db", agent_socket=estate.client.socket_path,
                        agent_timeout_s=10, freshness_ttl_s=60, log_level="WARNING", observe_on_startup=False)
    app = create_authenticated_app(settings, estate.database)
    with AuthenticatedTestClient(app, base_url=f"http://{ENDPOINT}:8080", client=(OPERATOR, 44321)) as client:
        # Feed lifecycle evidence at the agent transport, not the planner or change engine.
        def observe(*, target_unit_id, action, **kwargs):
            assert target_unit_id == TARGET
            context = estate.context(SystemdServiceAction(action), clear=action != "stop")
            return {"host_id": estate.host_id, "context": context.as_dict()}

        monkeypatch.setattr(app.state.context.client, "observe_systemd_lifecycle_context", observe)
        yield _browser(client)


def _plan_service(client, estate, action):
    response = client.post(f"{API}/runs", json={"operation": {
        "type": f"systemd.service.{action}", "object_id": estate.target().object_id}})
    assert response.status_code == 201, response.text
    return response.json()


def test_ordinary_service_decision(services, estate):
    run = _plan_service(services, estate, "restart")
    assert run["preview"]["how"]["eligibility"] == "eligible"
    estate.state.on_dispatch = _restarted
    result = _apply(services, run)
    assert result["state"] == "succeeded" and result["change"]["action"] == "restart"
    assert not result["guard"] and result["change"]["verification"]["outcome"] == "verified"


@pytest.mark.parametrize("action", ["retry", "release"])
def test_service_interruption_then_independent_recovery(services, estate, action):
    run = _plan_service(services, estate, "stop")
    assert run["preview"]["how"]["eligibility"] == "blocked"
    change = _apply(services, run)["change"]
    assert change["result"] == "recovery_required"
    recovery = change["recovery"]
    url = f"{API}/changes/{change['change_id']}/recovery/operator-{action}"
    body = {"accept_outcomes": True, "expected_recovery_reason": recovery["reason"]}
    if action == "release":
        body["note"] = "Review complete"
    headers = {"If-Recovery-Revision": str(recovery["revision"])}
    assert services.post(url, json=body, headers={"If-Recovery-Revision": "0"}).status_code == 409
    assert services.post(url, json=body | {"expected_recovery_reason": "different"}, headers=headers).status_code == 409
    estate.state.on_dispatch = _stopped
    response = services.post(url, json=body, headers=headers)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["result"] == "recovery_required" and result["change_id"] == change["change_id"]
    assert not result["recovery"]["object_write_locked"]
    attempt, = result["recovery"]["attempts"]
    assert attempt["operator_statement"] is None and attempt["releases_hold"]
    if action == "retry":
        assert attempt["outcome"] == "verified" and attempt["verification"]["observed_state"] == "inactive"
        row = estate.database.query_one("SELECT * FROM run_confirmations WHERE confirmation_id=?",
                                        (attempt["confirmation_id"],))
        assert row["consumed_by_attempt_id"] == attempt["mutation"]["attempt_id"]
        assert row["policy"] == "operator-choice/1" and row["typed_statement"] is None
    else:
        assert attempt["outcome"] == "resolved" and attempt["note"] == body["note"]
        assert attempt["host_effect"] == "none" and not attempt["mutation"] and not attempt["confirmation_id"]
        assert len(estate.rows("run_confirmations")) == 1
    assert services.post(url, json=body, headers=headers).status_code == 409
    assert len(estate.rows("change_recovery_attempts")) == 1
