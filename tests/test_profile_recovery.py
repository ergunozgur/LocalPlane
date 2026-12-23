"""Real SQLite, browser authentication, Run/Change and private reader; synthetic provider boundary."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import replace
from datetime import timedelta
import json
import multiprocessing
import os
from pathlib import Path
from select import select
from threading import Barrier
from time import monotonic
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from jeepney.low_level import HeaderFields as H, Message

from localplane.agent.providers import profile_nm as nm
from localplane.backend import profile_nm, profile_recovery
from localplane.backend.agent_client import AgentClient
from localplane.backend.app import create_app
from localplane.backend.auth import Authentication
from localplane.backend.domain.changes import RunEvent
from tests.conftest import TEST_AUTHORIZATION, TEST_MASTER_SECRET
from tests.test_network_profile import profile_store, rig  # noqa: F401
from tests.test_profile_nm import APPLY, CREATE, SAVE, automatic, lab, profile_lab  # noqa: F401


class Interrupted(BaseException):
    pass


def _browser(client):
    assert client.post("/api/v1/session", headers=TEST_AUTHORIZATION).status_code == 200
    client.headers.pop("authorization", None)
    client.headers["origin"] = str(client.base_url).rstrip("/")


@contextmanager
def _restart(lab, monkeypatch, *, database=None):
    """Reopen the file through the normal lifespan. Only the agent/provider are synthetic."""
    settings = lab.ctx.settings
    if database:
        settings = replace(settings, database_path=database)
    monkeypatch.setattr(AgentClient, "hello", lambda self: lab.hello)
    auth = Authentication(TEST_MASTER_SECRET, bind_host=settings.bind_host,
                          development_origin=settings.development_origin)
    with TestClient(create_app(settings, authentication=auth)) as client:
        _browser(client)
        change = client.app.state.context.changes.change_for_run(lab.run.run_id)
        url = f"/api/v1/changes/{change.change_id}"
        record = client.get(url).json()
        yield client, url, record


def _dying_writer(directory, stage, control, after_ack):
    """Run the actual engine in a disposable process; leave its observer alive."""
    patch = pytest.MonkeyPatch()
    store = profile_store(directory, patch)
    case = profile_lab(next(store), patch)
    send = nm._Connection.send

    def exit_at_boundary(peer=None, reply=None):
        control.send((case.run.run_id, peer, reply, case.daemon.calls))
        assert control.recv() == "exit"
        os._exit(37)  # No finally, response, shutdown hook or injected verdict.

    def pending(connection, message, serial):
        if message.header.fields[H.member] != stage:
            return send(connection, message, serial)
        reply = case.daemon.reply(message, connection.call_timeout)
        reply.header.fields[H.reply_serial] = serial
        reply.header.fields[H.destination] = connection.unique_name
        exit_at_boundary(connection.peer, reply.serialise(serial=2))

    if after_ack:
        provider = case.session._provider
        method = "save" if stage == SAVE else "reapply"
        call = getattr(provider, method)

        def acknowledged(*args):
            assert call(*args) is True
            assert not case.db.query("SELECT * FROM profile_call_receipts")
            exit_at_boundary()

        patch.setattr(provider, method, acknowledged)
    else:
        patch.setattr(nm._Connection, "send", pending)
    case.apply()


@pytest.mark.parametrize("after_ack", [False, True])
@pytest.mark.parametrize("stage", [SAVE, APPLY])
def test_observer_outlives_writer_and_requires_new_review(lab, monkeypatch, tmp_path, stage, after_ack):
    directory = tmp_path / "interrupted"
    context = multiprocessing.get_context("spawn")
    control, child = context.Pipe()
    writer = context.Process(target=_dying_writer, args=(directory, stage, child, after_ack))
    writer.start()
    child.close()
    try:
        assert control.poll(45)
        rid, peer, response, calls = control.recv()
        control.send("exit")
        writer.join(15)
        assert writer.exitcode == 37
    finally:
        control.close()
        if writer.is_alive():
            writer.terminate()
            writer.join(10)
    assert calls == ([CREATE, SAVE] if stage == SAVE else [CREATE, SAVE, APPLY])
    lab.run = SimpleNamespace(run_id=rid)
    lab.daemon.restore()
    database = directory / "fixture.db"
    with _restart(lab, monkeypatch, database=database) as (client, url, record):
        recovery = record["recovery"]
        assert recovery["reason"] == ("apply_write_unknown" if stage == SAVE else "apply_interrupted_after_write")
        headers = {"If-Recovery-Revision": str(recovery["revision"])}
        body = {"expected_recovery_reason": recovery["reason"]}

        def inspect():
            return client.post(url + "/recovery/profile-inspect", headers=headers, json=body).json()

        if not after_ack:
            with peer:
                first = inspect()
                assert first["classification"] == "restored" and first["checkpoint"] == "absent"
                assert not first["review_token"] and stage in " ".join(first["blockers"])
                unrelated = Message.from_buffer(response)
                unrelated.header.fields[H.reply_serial] += 1
                peer.sendall(unrelated.serialise(serial=3))
                assert not inspect()["review_token"]
                peer.sendall(response)
                assert select([peer], [], [], 10)[0] and peer.recv(1) == b""
        # Wait for the receipt transaction, not a presumed NetworkManager delay.
        deadline = monotonic() + 10
        db = client.app.state.context.database
        while len(db.query("SELECT * FROM profile_call_receipts")) != len(calls) - 1:
            assert monotonic() < deadline
            select([], [], [], 0.02)
        assert client.get(url).json() == record and recovery["object_write_locked"]
        review = inspect()
        token = review["review_token"]
        assert token and review["writer_stopped"] and review["classification"] == "restored"
    # A server restart invalidates that review, not the provider receipts.
    with _restart(lab, monkeypatch, database=database) as (client, url, reopened):
        assert reopened == record
        release = url + "/recovery/profile-release"
        decision = {**body, "accept_outcomes": True, "review_token": token}
        assert client.post(release, headers=headers, json=decision).status_code == 409
        decision["review_token"] = client.post(
            url + "/recovery/profile-inspect", headers=headers, json=body).json()["review_token"]
        assert client.post(release, headers=headers, json=decision).status_code == 200
        final = client.get(url).json()
        assert final["mutation"] == record["mutation"] and final["result"] == record["result"]
        assert final["recovery"]["state"] == "resolved"
        assert client.post(release, headers=headers, json=decision).status_code == 409
        assert client.get(url).json() == final and not lab.daemon.calls


@pytest.mark.parametrize("stage", [SAVE, APPLY])
def test_exit_does_not_drain_an_outstanding_call(lab, monkeypatch, stage):
    # The request left the writer but its handler can still run later. Every
    # other prerequisite clears, including the original checkpoint.
    outstanding = []
    mutate = lab.daemon.mutate

    def dispatch(name, *args):
        if name == stage:
            outstanding.append(name)
            raise Interrupted
        return mutate(name, *args)

    monkeypatch.setattr(lab.daemon, "mutate", dispatch)
    with pytest.raises(Interrupted):
        lab.apply()
    lab.daemon.restore()
    lab.grant.clear()
    with _restart(lab, monkeypatch) as (client, url, record):
        recovery = record["recovery"]
        headers = {"If-Recovery-Revision": str(recovery["revision"])}
        body = {"expected_recovery_reason": recovery["reason"]}
        result = client.post(url + "/recovery/profile-inspect", headers=headers, json=body).json()
        assert result["checkpoint"] == "absent" and result["classification"] == "restored"
        assert not result["writer_stopped"] and result["review_token"] is None
        assert any(stage in b and "completion" in b for b in result["blockers"])
        assert client.post(url + "/recovery/profile-release", headers=headers,
                           json={**body, "accept_outcomes": True, "review_token": "2000000000." + "a"*64}
                           ).status_code == 409
        assert client.get(url).json() == record and recovery["object_write_locked"]
        assert outstanding == [stage]
        assert lab.daemon.calls == ([CREATE, SAVE] if stage == SAVE else [CREATE, SAVE, APPLY])
        if stage == APPLY:
            # A missing Reapply receipt must not hide a contradictory Save binding.
            lab.daemon.bus_id = "b" * 32
            changed = client.post(url + "/recovery/profile-inspect", headers=headers, json=body).json()
            assert changed["classification"] == "unverified" and not changed["writer_stopped"]
            assert changed["saved"] is changed["review_token"] is None


def _hold(lab, stage=SAVE):
    client = lab.client
    provider = lab.session._provider
    method = "save" if stage == SAVE else "reapply"
    send = getattr(provider, method)

    def interrupt(*args):
        assert send(*args) is True
        raise Interrupted

    setattr(provider, method, interrupt)
    with pytest.raises(Interrupted):
        lab.apply()
    lab.grant.clear()
    change, = lab.ctx.changes.settle_interrupted()
    lab.url = f"/api/v1/changes/{change.change_id}"
    _browser(client)
    original = client.get(lab.url).json()
    reason = "apply_write_unknown" if stage == SAVE else "apply_interrupted_after_write"
    assert original["recovery"]["reason"] == reason
    assert original["recovery"]["available_actions"] == []
    assert original["mutation"]["outcome"] == ("write_unknown" if stage == SAVE else "written")
    lab.body = {"expected_recovery_reason": reason}
    lab.headers = {"If-Recovery-Revision": str(original["recovery"]["revision"])}
    lab.inspect = lambda: client.post(lab.url + "/recovery/profile-inspect", headers=lab.headers, json=lab.body)
    lab.release = lambda token: client.post(lab.url + "/recovery/profile-release", headers=lab.headers,
                                           json={**lab.body, "accept_outcomes": True, "review_token": token})
    return original


@pytest.mark.parametrize("stage", [SAVE, APPLY])
def test_profile_interruption_to_reviewed_release(lab, stage):
    original = _hold(lab, stage)
    client, daemon = lab.client, lab.daemon
    calls = [CREATE, SAVE] if stage == SAVE else [CREATE, SAVE, APPLY]
    pending = lab.inspect().json()
    assert pending["prior"]["method"] == "auto" and pending["requested"]["method"] == "manual"
    assert pending["checkpoint"] == "present" and pending["review_token"] is None
    assert pending["saved"] == pending["requested"]
    bus = daemon.bus_id
    daemon.bus_id = "b" * 32
    assert lab.inspect().json()["classification"] == "unverified"
    daemon.bus_id = bus
    daemon.restore()
    daemon.saved["connection"]["timestamp"] = ("t", 1700009999)
    report = lab.inspect().json()
    assert report["classification"] == "restored" and report["review_token"]
    assert report["saved"] == report["applied"] == report["prior"]
    assert report["saved_version"] == "24" and report["applied_version"] == ("10" if stage == SAVE else "11")
    assert report["active"] != report["prior_active"] and report["checkpoint"] == "absent"
    assert report["live_route"] == report["dns_answer"] == report["access"] == "unmeasured"
    assert client.get(lab.url).json() == original
    token = report["review_token"]
    released = lab.release(token)
    assert released.status_code == 200, released.text
    # Discard response; only the durable Change is needed.
    final = client.get(lab.url).json()
    assert final == released.json()
    assert final["result"] == original["result"] == "recovery_required"
    assert final["mutation"] == original["mutation"] and final["events"][:-2] == original["events"]
    record = final["recovery"]
    assert record["state"] == "resolved" and not record["object_write_locked"]
    assert record["reason"] == original["recovery"]["reason"]
    attempt, = record["attempts"]
    assert attempt["kind"] == "resolve" and attempt["outcome"] == "resolved"
    assert attempt["mutation"] is attempt["confirmation_id"] is attempt["operator_statement"] is None
    assert attempt["host_effect"] == "none"
    resolved, unlocked = final["events"][-2:]
    assert resolved["event"] == "recovery_resolved" and unlocked["event"] == "recovery_hold_released"
    assert resolved["detail"]["attempt_id"] == unlocked["detail"]["attempt_id"] == attempt["attempt_id"]
    assert resolved["detail"]["reviewed_revision"] == report["revision"]
    assert resolved["detail"]["source"] == "authenticated_request"
    assert resolved["detail"]["profile"]["classification"] == "restored"
    assert token not in released.text and "802-3-ethernet" not in released.text
    assert lab.release(token).status_code == lab.inspect().status_code == 409
    assert client.get(lab.url).json() == final
    assert daemon.calls == calls


def test_kept_change_has_no_hold(lab):
    lab.apply()
    change = lab.keep().change
    _browser(lab.client)
    url = f"/api/v1/changes/{change.change_id}"
    assert lab.client.get(url).json()["recovery"]["state"] == "not_required"
    assert lab.client.post(url + "/recovery/profile-inspect", headers={"If-Recovery-Revision": "0"},
                           json={"expected_recovery_reason": "apply_write_unknown"}).status_code == 409


def test_changed_configuration_is_a_new_decision_not_a_veto(lab):
    _hold(lab, APPLY)
    daemon = lab.daemon
    daemon.checkpoint = None
    first = lab.inspect().json()
    assert first["classification"] == "requested"
    daemon.saved = automatic()
    daemon.revision += 1
    assert lab.release(first["review_token"]).status_code == 409
    next_review = lab.inspect().json()
    assert next_review["classification"] == "diverged" and next_review["saved"] != next_review["applied"]
    daemon.generation += 1
    assert lab.release(next_review["review_token"]).status_code == 409
    daemon.saved["ipv4"]["route-metric"] = ("x", 400)
    daemon.saved["802-3-ethernet"]["mtu"] = ("u", 1300)
    final = lab.inspect().json()
    assert final["saved"]["metric"] == 400 and "mtu" not in json.dumps(final)
    assert lab.release(final["review_token"]).status_code == 200
    assert daemon.calls == [CREATE, SAVE, APPLY]


def test_missing_active_binding_and_dns_policy_only_change(lab):
    _hold(lab)
    daemon = lab.daemon
    daemon.restore()
    active = daemon.active
    daemon.active = "/"
    missing = lab.inspect().json()
    assert missing["classification"] == "unverified" and missing["review_token"] is None
    assert "hold stays locked" in missing["blockers"][0]
    daemon.active = active
    restored = lab.inspect().json()
    daemon.saved["ipv4"]["ignore-auto-dns"] = ("b", True)
    assert lab.release(restored["review_token"]).status_code == 409
    changed = lab.inspect().json()
    assert changed["classification"] == "diverged" and changed["review_token"]
    assert changed["saved"] == {**changed["applied"], "manual_dns": True}
    assert changed["revision"] == restored["revision"]
    assert lab.ctx.changes.lock_for(lab.run.run_id) and daemon.calls == [CREATE, SAVE]


@pytest.mark.parametrize("fault", ["device", "agent", "checkpoint", "session", "revision", "reason",
                                   "active", "remainder", "lock", "bus", "uuid", "boot"])
def test_changed_review_is_never_released(lab, fault):
    _hold(lab)
    d = lab.daemon
    checkpoint = d.checkpoint
    d.restore()
    token = lab.inspect().json()["review_token"]
    if fault == "device":
        lab.identity["device_path"] = "/devices/replacement"
        assert lab.inspect().json()["saved"] is None
    elif fault == "agent":
        lab.hello["agent"]["agent_instance_id"] = "replacement"
    elif fault == "checkpoint":
        d.checkpoint = checkpoint
    elif fault == "session":
        _browser(lab.client)
    elif fault == "revision":
        lab.headers["If-Recovery-Revision"] = "0"
    elif fault == "reason":
        lab.body["expected_recovery_reason"] = "apply_interrupted_after_write"
    elif fault == "active":
        d.active += "1"
    elif fault == "bus":
        d.bus_id = "b" * 32  # same owner, paths, versions and settings on another bus
    elif fault == "uuid":
        prop = d.prop
        d.prop = lambda path, iface, name: ("s", "other") if name == "Uuid" else prop(path, iface, name)
    elif fault == "boot":
        lab.hello["host"]["boot_id"] = lab.identity["boot_id"] = "new-boot"
    elif fault == "remainder":
        d.saved["connection"]["timestamp"] = ("t", 1700000001)
    else:
        lab.db.execute("UPDATE object_write_locks SET acquired_at='replacement' WHERE run_id=?", (lab.run.run_id,))
    assert lab.release(token).status_code == 409
    assert lab.ctx.changes.lock_for(lab.run.run_id) and not lab.db.query("SELECT * FROM change_recovery_attempts")
    assert d.calls == [CREATE, SAVE]


def test_session_and_decision_wire_contract(lab):
    _hold(lab)
    lab.daemon.restore()
    c = lab.client
    token = lab.inspect().json()["review_token"]
    path = lab.url + "/recovery/profile-release"
    body = {**lab.body, "review_token": token, "accept_outcomes": True}
    assert c.post(path, headers={**lab.headers, "Content-Type": "application/json"},
                  content=json.dumps(body)[:-1] + ',"accept_outcomes":true}').status_code == 422
    for extra in ({"accept_outcomes": 1}, {"force": True}, {"review_token": "x"}):
        assert c.post(path, headers=lab.headers, json={**body, **extra}).status_code == 422
    assert c.post(path, json=body).status_code == 422
    for headers in ({"If-Recovery-Confirmation": "x"}, {"If-Recovery-Revision": "1.0"}):
        assert c.post(path, headers={**lab.headers, **headers}, json=body).status_code == 422
    for headers, status in ((TEST_AUTHORIZATION, 401), ({"Origin": "https://other.invalid"}, 403)):
        assert c.post(path, json=body, headers={**lab.headers, **headers}).status_code == status
    assert c.delete("/api/v1/session").status_code == 204
    assert lab.release(token).status_code == lab.inspect().status_code == 401
    assert lab.ctx.changes.lock_for(lab.run.run_id) and lab.daemon.calls == [CREATE, SAVE]


def test_expires_review(lab, monkeypatch):
    _hold(lab)
    lab.daemon.restore()
    token = lab.inspect().json()["review_token"]
    now = profile_recovery._now
    monkeypatch.setattr(profile_recovery, "_now", lambda: now() + timedelta(minutes=3))
    monkeypatch.setattr(profile_nm, "_now", profile_recovery._now)
    assert lab.release(token).status_code == 409
    assert lab.ctx.changes.lock_for(lab.run.run_id)


def test_revision_advanced_while_checking_cannot_release(lab, monkeypatch):
    original = _hold(lab)
    lab.daemon.restore()
    token = lab.inspect().json()["review_token"]
    read = profile_nm.inspect_after_interruption

    def advanced(*args):
        value = read(*args)
        with lab.db.transaction():
            lab.ctx.changes._append(lab.run.run_id, RunEvent.RECOVERY_REQUIRED,
                                    change_id=original["change_id"], detail={"reason": original["recovery"]["reason"]})
        return value

    monkeypatch.setattr(profile_nm, "inspect_after_interruption", advanced)
    response = lab.release(token)
    assert response.status_code == 409 and response.json()["error"]["code"] == "recovery_revision_mismatch"
    assert lab.ctx.changes.lock_for(lab.run.run_id)


def test_profile_contract_matches_snapshot_and_requires_session(lab):
    contract = lab.client.app.openapi()
    assert contract == json.loads((Path(__file__).parents[1] / "web/openapi.json").read_text())
    for action in ("inspect", "release"):
        route = contract["paths"]["/api/v1/changes/{change_id}/recovery/profile-" + action]["post"]
        assert route["security"] == contract["paths"]["/api/v1/session"]["delete"]["security"]


def test_two_reviewers_cannot_release_twice(lab, monkeypatch):
    _hold(lab)
    lab.daemon.restore()
    token = lab.inspect().json()["review_token"]
    barrier = Barrier(2, timeout=5)
    read = profile_nm.inspect_after_interruption

    def simultaneous(*args):
        value = read(*args)
        barrier.wait()
        return value

    monkeypatch.setattr(profile_nm, "inspect_after_interruption", simultaneous)
    with ThreadPoolExecutor(2) as pool:
        responses = list(pool.map(lab.release, [token, token]))
    assert sorted(r.status_code for r in responses) == [200, 409]
    assert len(lab.db.query("SELECT * FROM change_recovery_attempts")) == 1
    assert lab.daemon.calls == [CREATE, SAVE]
