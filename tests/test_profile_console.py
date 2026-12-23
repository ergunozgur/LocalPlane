"""Stock HTTP routes, synthetic accepted connection, real transaction store and serialized NM peer."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
import socket
from threading import Event
import time
from types import SimpleNamespace

import pytest

from localplane.agent.capabilities import _probe_profile
from localplane.agent.providers import profile_nm as nm
from localplane.agent.providers.linux_route import LinuxRouteProvider
from localplane.backend import profile_console, profile_observer
from localplane.backend.auth import SESSION_COOKIE
from localplane.backend.config import Settings
from localplane.backend.serving_files import ServingConfigurationError
from localplane.backend.tls import profile_listener, server_config, validate_transport
from tests.conftest import FakeRouteQuery, TEST_AUTHORIZATION, netlink_route
from tests.test_network_profile import rig  # noqa: F401
from tests.test_profile_nm import APPLY, CREATE, KEEP, SAVE, lab, observe_interface  # noqa: F401
from tests.test_profile_recovery import _browser, _restart
from tests.test_profile_transaction import NEW


@pytest.fixture
def console(lab, monkeypatch):
    client = lab.client
    _browser(client)
    cap = _probe_profile("eth0")
    assert cap.status == "available"
    lab.hello["capabilities"] = [cap.as_dict()]
    monkeypatch.setattr(socket, "if_nametoindex", lambda name: 2)
    lab.nic = b"eth0\0"
    lab.sock.getsockopt = lambda level, opt, size: lab.nic
    lab.started = time.monotonic_ns()
    lab.closed = False
    transport = SimpleNamespace(is_closing=lambda: lab.closed, get_extra_info=lambda key: lab.sock)
    app = client._transport.app

    async def accepted(scope, receive, send):
        scope["state"]["profile_connection"] = (lab.started, transport)
        scope.update(client=lab.sock.getpeername(), server=lab.sock.getsockname())
        await app(scope, receive, send)

    monkeypatch.setattr(client._transport, "app", accepted)
    monkeypatch.setattr(client.app.state, "context", replace(lab.ctx, settings=replace(
        lab.ctx.settings, profile_interface="eth0")))
    monkeypatch.setattr(lab.ctx.coordinator, "refresh_network", lambda: observe_interface(lab.db, lab.record))
    lab.plan_url = f"/api/v1/network/interfaces/{lab.record.object_id}/connectivity/profile/plan"
    return lab


def _decision(status):
    data = dict(accept_outcomes=True, preview_id=status["preview_id"],
                expected_preview_digest=status["preview_digest"], review_token=status["review_token"])
    if status["change_id"]:
        data["change_id"] = status["change_id"]
    return data


def _begin(c):
    response = c.client.post(c.plan_url, json=c.draft.model_dump())
    assert response.status_code == 200, response.text
    status = response.json()
    assert (status["prior_saved_version"], status["prior_applied_version"]) == ("22", "9")
    c.run_id = status["run_id"]
    c.url = "/api/v1/runs/" + c.run_id + "/profile-"
    assert c.daemon.calls == []
    c.apply_body = _decision(status)
    result = c.client.post(c.url + "apply", json=c.apply_body)
    assert result.status_code == 200, result.text
    assert result.json()["state"] == "guarded", result.text
    assert c.daemon.calls == [CREATE, SAVE, APPLY]
    c.reconnect()
    return result.json()["change_id"]


def test_console_apply_keep_and_wrong_ingress(console):
    c = console
    cid = _begin(c)
    assert c.client.post(c.url + "apply", json=c.apply_body).status_code == 409
    assert not c.client.get(c.url + "status").json()["review_token"]  # existing connection
    c.started = time.monotonic_ns()
    status = c.client.get(c.url + "status").json()
    assert status["review_token"] and status["change_id"] == cid and 0 < status["seconds_left"] <= 60, status
    keep = _decision(status)
    c.nic = b"eth1\0"
    assert c.client.post(c.url + "keep", json=keep, headers={"X-Forwarded-For": "192.0.2.1"}).status_code == 409
    assert c.daemon.calls == [CREATE, SAVE, APPLY]
    c.nic = b"eth0\0"
    result = c.client.post(c.url + "keep", json=keep)
    assert result.status_code == 200 and result.json()["state"] == "succeeded", result.text
    assert c.client.post(c.url + "keep", json=keep).status_code == 409
    assert c.client.get(c.url + "status").json()["locked"] is False
    assert c.daemon.calls == [CREATE, SAVE, APPLY, KEEP]


@pytest.mark.parametrize("offset_ns", [-1, 0], ids=["before-hold", "at-hold"])
def test_keep_requires_connection_started_after_guard_hold(console, offset_ns):
    c = console
    cid = _begin(c)
    changes = c.ctx.changes
    held_ns = profile_console._held(changes, changes.change_for_run(c.run_id))["held_ns"]
    lock = changes.lock_for(c.run_id)
    checkpoint = c.daemon.checkpoint, c.daemon.created
    assert lock and checkpoint[0] and c.sock.getsockname()[0] == NEW

    # Only the synthetic connection start varies, not the new endpoint or session.
    c.started = held_ns + offset_ns
    stale = c.client.get(c.url + "status").json()
    assert stale["state"] == "guarded" and stale["locked"] and stale["change_id"] == cid
    assert stale["review_token"] is None and "Reconnect after Apply" in stale["blocker"]

    c.started = held_ns + 1
    fresh = c.client.get(c.url + "status").json()
    assert fresh["review_token"] and fresh["change_id"] == cid
    keep = _decision(fresh)
    c.started = held_ns + offset_ns
    refused = c.client.post(c.url + "keep", json=keep)
    assert refused.status_code == 409, refused.text
    assert refused.json()["error"]["message"] == stale["blocker"]
    assert c.daemon.calls == [CREATE, SAVE, APPLY]
    assert (c.daemon.checkpoint, c.daemon.created) == checkpoint
    assert changes.lock_for(c.run_id) == lock

    c.started = held_ns + 1
    result = c.client.post(c.url + "keep", json=keep)
    assert result.status_code == 200 and result.json()["state"] == "succeeded", result.text
    assert c.daemon.calls == [CREATE, SAVE, APPLY, KEEP]
    assert c.daemon.checkpoint is None and changes.lock_for(c.run_id) is None


def test_same_address_local_peer_cannot_keep_on_device_bound_socket(console, monkeypatch):
    c = console
    _begin(c)
    checkpoint = c.daemon.checkpoint
    c.started = time.monotonic_ns()
    address = c.sock.getsockname()[0]
    c.sock.getpeername = lambda: (address, 123)
    # The accepted socket still has the correct device binding, but the
    # kernel routes this host's own address via lo (RTN_LOCAL).
    query = FakeRouteQuery(replies={address: netlink_route(
        destination=address, preferred_source=address, route_type=2, oif_index=1, table=255)})

    def local_route(peer):
        return dict(host_id=c.target.host, agent_instance_id=c.target.agent,
                    route=LinuxRouteProvider(query=query).observe_route(peer).as_dict())

    monkeypatch.setattr(c.ctx.client, "observe_route", local_route)
    keep = _decision(c.client.get(c.url + "status").json())
    assert c.client.post(c.url + "keep", json=keep).status_code == 409
    assert query.requests == [address]
    assert checkpoint and c.daemon.checkpoint == checkpoint
    assert c.daemon.calls == [CREATE, SAVE, APPLY]


def test_new_origin_sign_in_and_lost_keep_reply(console):
    c = console
    cid = _begin(c)
    c.started = time.monotonic_ns()
    # A browser opening the saved URL on another IP has no old session.
    c.client.cookies.clear()
    assert c.client.get(c.url + "status").status_code == 401
    _browser(c.client)
    detail = f"/api/v1/runs/{c.run_id}"
    assert c.client.get(detail).json()["change"]["change_id"] == cid
    keep = _decision(c.client.get(c.url + "status").json())
    c.client.post(c.url + "keep", json=keep)  # discard response
    assert c.client.get(detail).json()["state"] == "succeeded"
    assert not c.client.get(c.url + "status").json()["review_token"]
    assert c.daemon.calls == [CREATE, SAVE, APPLY, KEEP]


def test_second_keep_during_destroy_cannot_claim_again(console, monkeypatch):
    c = console
    _begin(c)
    c.started = time.monotonic_ns()
    keep = _decision(c.client.get(c.url + "status").json())
    sending, finish = Event(), Event()
    destroy = nm._Bus.destroy

    def blocked(bus, path):
        sending.set()
        assert finish.wait(10)
        return destroy(bus, path)

    monkeypatch.setattr(nm._Bus, "destroy", blocked)
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(c.client.post, c.url + "keep", json=keep)
        try:
            assert sending.wait(10)
            assert c.client.post(c.url + "keep", json=keep).status_code == 409
        finally:
            finish.set()
        assert first.result().json()["state"] == "succeeded"
    assert c.daemon.calls == [CREATE, SAVE, APPLY, KEEP]


def test_lost_destroy_ack_is_not_a_kept_or_releasable_change(console):
    c = console
    cid = _begin(c)
    c.started = time.monotonic_ns()
    keep = _decision(c.client.get(c.url + "status").json())
    c.daemon.lost = KEEP
    c.client.post(c.url + "keep", json=keep)
    status = c.client.get(c.url + "status").json()
    assert status["state"] == "recovery_required" and status["locked"] and not status["review_token"]
    assert c.client.post(c.url + "keep", json=keep).status_code == 409
    detail = f"/api/v1/changes/{cid}"
    recovery = c.client.get(detail).json()["recovery"]
    report = c.client.post(detail + "/recovery/profile-inspect",
                           headers={"If-Recovery-Revision": str(recovery["revision"])},
                           json={"expected_recovery_reason": recovery["reason"]}).json()
    assert not report["review_token"] and any("later operation" in b for b in report["blockers"])
    assert c.daemon.calls == [CREATE, SAVE, APPLY, KEEP]


@pytest.mark.parametrize("fault", ["session", "disconnect", "deadline"])
def test_last_checkpoint_read_can_refuse_keep_before_send(console, monkeypatch, fault):
    c = console
    cid = _begin(c)
    c.started = time.monotonic_ns()
    keep = _decision(c.client.get(c.url + "status").json())
    token = c.client.cookies[SESSION_COOKIE]
    original = nm._Bus.checkpoint
    reads = 0

    def interrupt(bus):
        nonlocal reads
        checkpoint = original(bus)
        if c.ctx.runs.get(c.run_id).state == "verifying":
            reads += 1
            if reads == 3:  # double sample, then the final blocking lease check
                if fault == "session":
                    assert c.client.app.state.authentication.sessions.revoke(token)
                elif fault == "disconnect":
                    c.closed = True
                else:
                    c.daemon.elapsed = 59000
        return checkpoint

    monkeypatch.setattr(nm._Bus, "checkpoint", interrupt)
    c.client.post(c.url + "keep", json=keep)
    assert reads == 3 and c.daemon.calls == [CREATE, SAVE, APPLY]
    c.closed = False
    _browser(c.client)
    url = f"/api/v1/changes/{cid}"
    recovery = c.client.get(url).json()["recovery"]
    assert recovery["reason"] == "guard_unreachable" and recovery["object_write_locked"]
    c.daemon.restore()
    headers = {"If-Recovery-Revision": str(recovery["revision"])}
    body = {"expected_recovery_reason": recovery["reason"]}
    report = c.client.post(url + "/recovery/profile-inspect", headers=headers, json=body).json()
    assert report["classification"] == "restored" and report["review_token"], report
    result = c.client.post(url + "/recovery/profile-release", headers=headers,
                           json={**body, "accept_outcomes": True, "review_token": report["review_token"]})
    assert result.status_code == 200 and not result.json()["recovery"]["object_write_locked"]
    assert c.daemon.calls == [CREATE, SAVE, APPLY]


def test_expired_review_cannot_apply(console, monkeypatch):
    c = console
    plan = c.client.post(c.plan_url, json=c.draft.model_dump()).json()
    deadline = profile_console.datetime.fromisoformat(plan["plan_expires_at"])
    monkeypatch.setattr(profile_console, "_now", lambda: deadline)
    url = f"/api/v1/runs/{plan['run_id']}/profile-"
    assert not c.client.get(url + "status").json()["review_token"]
    assert c.client.post(url + "apply", json=_decision(plan)).status_code == 409
    assert not c.daemon.calls


@pytest.mark.parametrize("stage", [SAVE, APPLY])
def test_revoked_after_observer_handoff_never_sends(console, monkeypatch, stage):
    c = console
    plan = c.client.post(c.plan_url, json=c.draft.model_dump()).json()
    token = c.client.cookies[SESSION_COOKIE]
    original = profile_observer.Dispatch.prepare
    revoked = []

    def watch(self, connection, binding):
        original(self, connection, binding)
        write = self._child.stdin.write

        def delayed_handoff(data):
            written = write(data)
            if stage.encode() in data:
                revoked.append(c.client.app.state.authentication.sessions.revoke(token))
            return written

        monkeypatch.setattr(self._child.stdin, "write", delayed_handoff)

    monkeypatch.setattr(profile_observer.Dispatch, "prepare", watch)
    url = f"/api/v1/runs/{plan['run_id']}/profile-"
    c.client.post(url + "apply", json=_decision(plan))
    assert revoked == [True]
    assert c.daemon.calls == ([CREATE] if stage == SAVE else [CREATE, SAVE])
    _browser(c.client)
    status = c.client.get(url + "status").json()
    assert status["state"] == "recovery_required" and status["locked"] and not status["review_token"]


def test_saved_mismatch_cannot_offer_keep(console):
    c = console
    c.daemon.fault = "edited"
    status = c.client.post(c.plan_url, json=c.draft.model_dump()).json()
    url = f"/api/v1/runs/{status['run_id']}/profile-"
    c.client.post(url + "apply", json=_decision(status))
    result = c.client.get(url + "status").json()
    assert result["reason"] == "profile_unproven" and result["locked"] and not result["review_token"]
    assert c.daemon.calls == [CREATE, SAVE]


def test_default_listener_and_opt_in(monkeypatch, tmp_path):
    settings = Settings.from_env({})
    assert not settings.profile_interface
    config = server_config(settings, object(), 8080)
    assert config.host == "127.0.0.1" and config.http == "auto" and not config.proxy_headers
    assert _probe_profile(None).status == "unavailable"
    enabled = Settings.from_env({"LOCALPLANE_PROFILE_INTERFACE": "eth0"})
    with pytest.raises(ServingConfigurationError):
        validate_transport(enabled)
    enabled = replace(enabled, bind_host="0.0.0.0", tls_cert_path=tmp_path / "cert", tls_key_path=tmp_path / "key")
    calls = []
    listener = SimpleNamespace(setsockopt=lambda *a: calls.append(a), bind=lambda addr: calls.append(addr))
    monkeypatch.setattr(socket, "socket", lambda *args: listener)
    assert profile_listener(enabled, 8443) is listener
    assert calls[0] == (socket.SOL_SOCKET, socket.SO_BINDTODEVICE, b"eth0\0")
    assert calls[-1] == ("0.0.0.0", 8443)


@pytest.mark.parametrize("restart", [False, True])
def test_abandoned_verified_change_requires_review(console, monkeypatch, restart):
    c = console
    cid = _begin(c)
    c.run = c.ctx.runs.get(c.run_id)
    c.started = time.monotonic_ns()
    keep = _decision(c.client.get(c.url + "status").json())

    def release(client, url, record):
        assert record["change_id"] == cid and record["result"] == "recovery_required"
        recovery = record["recovery"]
        assert recovery["reason"] == "guard_unreachable" and recovery["object_write_locked"]
        headers = {"If-Recovery-Revision": str(recovery["revision"])}
        body = {"expected_recovery_reason": recovery["reason"]}
        check = url + "/recovery/profile-inspect"
        assert not client.post(check, headers=headers, json=body).json()["review_token"]
        c.daemon.restore()
        report = client.post(check, headers=headers, json=body).json()
        assert report["classification"] == "restored" and report["review_token"], report
        response = client.post(url + "/recovery/profile-release", headers=headers,
                               json={**body, "accept_outcomes": True, "review_token": report["review_token"]})
        assert response.status_code == 200 and not response.json()["recovery"]["object_write_locked"]
        assert response.json()["result"] == record["result"]
        assert c.daemon.calls == [CREATE, SAVE, APPLY]

    if restart:
        with _restart(c, monkeypatch) as (client, url, record):
            release(client, url, record)
    else:
        c.daemon.elapsed = 61000
        assert c.client.post(c.url + "keep", json=keep).status_code == 409
        profile_console.expire(c.ctx)
        url = f"/api/v1/changes/{cid}"
        release(c.client, url, c.client.get(url).json())


def test_review_does_not_authorize_another_session_or_edit(console):
    c = console
    plan = c.client.post(c.plan_url, json=c.draft.model_dump()).json()
    url = f"/api/v1/runs/{plan['run_id']}/profile-"
    data = _decision(plan)
    for headers in [TEST_AUTHORIZATION, {"origin": "https://other.invalid"}]:
        assert c.client.post(url + "apply", headers=headers, json=data).status_code in (401, 403)
    for patch in [{"accept_outcomes": 1}, {"command": "no"}, {"change_id": "not-allowed"}]:
        assert c.client.post(url + "apply", json={**data, **patch}).status_code == 422
    _browser(c.client)
    assert c.client.post(url + "apply", json=data).status_code == 409
    refreshed = _decision(c.client.get(url + "status").json())
    assert data != refreshed
    c.daemon.revision += 1
    assert c.client.post(url + "apply", json=refreshed).status_code == 409
    assert not c.daemon.calls


def test_slow_save_refreshes_route_without_moving_checkpoint(console, monkeypatch):
    c = console
    route = c.ctx.client.observe_route
    observed = []
    mutate = c.daemon.mutate

    def disk(name, *args):
        response = mutate(name, *args)
        if name == SAVE:
            # Exceed the five-second route lifetime inside the eight-second disk budget.
            time.sleep(5.1)
            c.daemon.elapsed += 5100
        return response

    def observe(peer):
        observed.append(tuple(c.daemon.calls))
        return route(peer)

    monkeypatch.setattr(c.daemon, "mutate", disk)
    monkeypatch.setattr(c.ctx.client, "observe_route", observe)
    _begin(c)
    assert observed == [(), (), (CREATE, SAVE)]
    assert c.client.get(c.url + "status").json()["seconds_left"] <= 55


def test_unauthorized_capability_and_default_transport_do_not_publish(console, monkeypatch):
    c = console
    c.hello["capabilities"][0]["detail"]["interface"] = "eth1"
    assert c.client.post(c.plan_url, json=c.draft.model_dump()).status_code == 409
    monkeypatch.setattr(c.client.app.state, "context", c.ctx)
    c.hello["capabilities"][0]["detail"]["interface"] = "eth0"
    assert c.client.post(c.plan_url, json=c.draft.model_dump()).status_code == 409
    assert not c.daemon.calls and not c.db.query("SELECT run_id FROM runs")


@pytest.mark.parametrize("fault", ["saved", "owner", "device", "session", "change", "lease", "route"])
def test_keep_does_not_borrow_proof(console, monkeypatch, fault):
    c = console
    _begin(c)
    c.started = time.monotonic_ns()
    keep = _decision(c.client.get(c.url + "status").json())
    if fault == "saved":
        c.daemon.revision += 1
    elif fault == "owner":
        c.hello["capabilities"][0]["detail"]["owner"] = ":1.77"
    elif fault == "device":
        c.identity["kernel_device"] = "2:4"
    elif fault == "session":
        _browser(c.client)
    elif fault == "change":
        keep["change_id"] = "another"
    elif fault == "lease":
        c.daemon.checkpoint = None
    else:
        route = c.ctx.client.observe_route

        def wrong(peer):
            reply = route(peer)
            reply["route"]["route"]["oif_index"] = 4
            return reply

        monkeypatch.setattr(c.ctx.client, "observe_route", wrong)
    response = c.client.post(c.url + "keep", json=keep)
    assert response.status_code == 409, response.text
    assert c.daemon.calls == [CREATE, SAVE, APPLY]
    assert c.client.get(c.url + "status").json()["locked"]
