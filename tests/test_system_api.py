"""Transient System observations with in-memory protocol frames and synthetic readers."""

import json
from pathlib import Path
import time
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from localplane.agent.capabilities import _probe_system
from localplane.agent.providers import system, system_clock, system_kernel, system_packages
from localplane.agent.service import AgentService
from localplane.backend.agent_client import AgentError
from localplane.backend.app import classify_request
from localplane.backend.config import Settings
from localplane.maintenance import MaintenanceController
from localplane.protocol.diagnostic_policy import LoadedDiagnosticPolicy
from localplane.protocol.wire import (
    CODEC, MUTATING_METHODS, SYSTEM_OBSERVATION_SECONDS, SYSTEM_OUTPUT_BYTES,
    ErrorCode, Method, ProtocolError,
)
from tests.conftest import AuthenticatedTestClient, TEST_AUTHORIZATION, create_authenticated_app


CASES = {
    "clock": (system_clock, Method.SYSTEM_OBSERVE_CLOCK, "ClockReport", "routes/system/clock.test.json"),
    "kernel": (system_kernel, Method.SYSTEM_OBSERVE_KERNEL, "KernelReport", "test/fixtures/system-kernel.json"),
    "packages": (system_packages, Method.SYSTEM_OBSERVE_PACKAGES, "PackageReport",
                 "routes/system/package-report.fixture.json"),
}
WEB = Path(__file__).parents[1] / "web/src"


def _read(name):
    return json.loads((WEB / CASES[name][3]).read_text(encoding="utf-8"))


def _reader(name):
    report = _read(name)
    return lambda: report


@pytest.fixture
def wired(tmp_path, monkeypatch, database):
    # Do not probe unrelated routes, sockets, policy files or host capabilities.
    for name, (module, *_) in CASES.items():
        monkeypatch.setattr(module, "collect", _reader(name))
    for target in ("localplane.agent.service", "localplane.backend.app"):
        monkeypatch.setattr(f"{target}.load_diagnostic_policy", lambda: LoadedDiagnosticPolicy("unsafe", None))
    monkeypatch.setattr(AgentService, "_discover", lambda self: tuple(
        _probe_system(f"system.{name}.observe") for name in CASES
    ))
    slot = system.SystemCollector()
    monkeypatch.setattr(system, "COLLECTOR", slot)
    monkeypatch.setattr(slot, "observe", Mock(wraps=slot.observe))
    root = tmp_path / "maintenance"
    maintenance = MaintenanceController(root, service="test")
    maintenance.initialize()
    maintenance.open_window()
    service = AgentService(root=tmp_path, sysfs_net=tmp_path, maintenance=maintenance,
                           helper_socket=tmp_path / "absent.sock", docker_socket=tmp_path / "absent.sock")

    def exchange(path, codec, timeout_s, method, params, fail, **kwargs):
        assert timeout_s > SYSTEM_OBSERVATION_SECONDS
        token, operation, inputs = codec.decode_request(codec.request("test", method, params))
        try:
            frame = codec.ok(token, service.handle(operation, inputs))
        except ProtocolError as exc:
            frame = codec.failure(token, exc.code, exc.message, exc.detail)
        _, ok, result, error = codec.decode_response(frame)
        if not ok:
            raise fail(error["code"], error["message"], error["detail"], True)
        return result

    monkeypatch.setattr("localplane.backend.agent_client.ipc.call", exchange)
    try:
        settings = Settings(database.path, tmp_path / "absent.sock", 0.1, 60, "WARNING", False, maintenance_dir=root)
        app = create_authenticated_app(settings, database)
        with AuthenticatedTestClient(app) as client:
            assert maintenance.state().active
            service.handle(Method.CAPABILITIES_LIST, {})
            slot.observe.assert_not_called()
            yield client, service, slot
    finally:
        end = time.monotonic() + 2
        while slot._child is not None and slot._child.poll() is None:
            assert time.monotonic() < end
            time.sleep(0.01)


@pytest.mark.parametrize("name", CASES)
def test_closed_read_through_agent_during_maintenance(wired, name, database):
    client, service, slot = wired
    module, method, model, _ = CASES[name]
    path = f"/api/v1/system/{name}/observe"
    assert classify_request("POST", path) == "read"
    assert method not in MUTATING_METHODS
    capability = next(c for c in service.capabilities if c.capability == f"system.{name}.observe")
    assert capability.usable and not capability.mutating
    assert capability.reason == "on_demand_access_unverified"
    operation = client.get("/openapi.json").json()["paths"][path]["post"]
    assert "requestBody" not in operation
    assert operation["responses"]["200"]["content"]["application/json"]["schema"] == {
        "$ref": f"#/components/schemas/{model}",
    }
    before = database.connection.total_changes
    response = client.post(path)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == _read(name)
    assert database.connection.total_changes == before
    slot.observe.assert_called_once_with(module.collect)


@pytest.mark.parametrize("name", CASES)
def test_auth_origin_and_no_inputs_before_dispatch(wired, name):
    client, service, slot = wired
    path = f"/api/v1/system/{name}/observe"
    anonymous = TestClient(client.app)
    try:
        assert anonymous.post(path, content=b"private").status_code == 401
        assert anonymous.post("/api/v1/session", headers=TEST_AUTHORIZATION).status_code == 200
        assert anonymous.post(path).status_code == 403
    finally:
        anonymous.close()
    assert client.get(path).status_code == 405
    assert client.post(path + "?private=1").status_code == 400
    for body in (b"{}", b"null", b'{"path":"private"}', b"private", iter([b"pri", b"vate"])):
        response = client.post(path, content=body)
        assert response.status_code == 400 and "private" not in response.text
    method = CASES[name][1]
    request = json.loads(CODEC.request("test", method))
    for params in ({"private": 1}, [], False, None, ""):
        with pytest.raises(ProtocolError) as refused:
            CODEC.decode_request(json.dumps(request | {"params": params}).encode())
        assert refused.value.code == ErrorCode.INVALID_PARAMS
        assert "private" not in str(refused.value)
        with pytest.raises(ProtocolError):
            service.handle(method, params)
    service._capabilities = ()
    assert client.post(path).json()["error"]["code"] == "capability_unavailable"
    slot.observe.assert_not_called()


def test_older_agent_and_private_errors(wired, monkeypatch):
    client, service, _ = wired
    path = "/api/v1/system/kernel/observe"
    del service._handlers[Method.SYSTEM_OBSERVE_KERNEL]
    response = client.post(path)
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "unsupported_method"
    assert "supported" not in response.json()["error"]["detail"]
    agent = client.app.state.context.client
    for code, status in (("private", 502), ("unauthorized_peer", 502), ("agent_unavailable", 503)):
        monkeypatch.setattr(agent, "observe_system_kernel",
                            Mock(side_effect=AgentError(code, "private", {"path": "private"})))
        response = client.post(path)
        assert response.status_code == status and "private" not in response.text
        assert response.json()["error"]["code"] == (code if code != "private" else "system_agent_error")


def test_session_observation_requires_matching_origin(wired):
    client, _, slot = wired
    browser = TestClient(client.app)
    path = "/api/v1/system/clock/observe"
    try:
        assert browser.post("/api/v1/session", headers=TEST_AUTHORIZATION).status_code == 200
        assert browser.post(path, headers={"Origin": "http://other.invalid"}).status_code == 403
        slot.observe.assert_not_called()
        assert browser.post(path, headers={"Origin": "http://testserver"}).json() == _read("clock")
        slot.observe.assert_called_once()
    finally:
        browser.close()


@pytest.mark.parametrize("name", CASES)
def test_closed_reports_reject_extra_and_malformed_evidence(wired, name, monkeypatch):
    client, _, slot = wired
    report = _read(name)
    nested = report["rows"][0] if name == "packages" else report[name]
    nested["private"] = "private"
    path = f"/api/v1/system/{name}/observe"
    for result in (report, {"status": "private"}, {"private": "x" * SYSTEM_OUTPUT_BYTES}):
        monkeypatch.setattr(slot, "observe", lambda collect: result)
        response = client.post(path)
        assert response.status_code == 502 and "private" not in response.text
    if name == "packages":
        monkeypatch.setattr(slot, "observe", lambda collect: _read(name) | {"held_count": True})
        assert client.post(path).status_code == 502


def test_full_package_page_can_outlast_storage_work_budget(wired, monkeypatch):
    client, _, slot = wired
    report = _read("packages")
    row = report["rows"][1]
    report.update(installed_count=256, held_count=0, compared_count=256, available_count=256)
    report["rows"] = [
        row | {"name": f"{i:03}" + "a" * 125, "installed": "1" * 128, "candidate": "2" * 128}
        for i in range(256)
    ]

    def collect():
        time.sleep(0.6)
        return report

    monkeypatch.setattr(system_packages, "collect", collect)
    with slot._lock:
        assert client.post("/api/v1/system/clock/observe").json()["error"]["code"] == "system_busy"
    response = client.post("/api/v1/system/packages/observe")
    assert response.status_code == 200 and response.json() == report


def test_timeout_retains_shared_slot_until_reaped(wired, monkeypatch):
    client, _, slot = wired
    child = Mock(stdout=None)
    child.poll.return_value = None
    spawn = Mock(return_value=child)
    monkeypatch.setattr(system, "_SystemChild", spawn)
    receive = Mock(side_effect=system.CollectionTimeout("private"))
    monkeypatch.setattr(slot, "_receive", receive)
    start = time.monotonic()
    try:
        response = client.post("/api/v1/system/packages/observe")
        assert response.status_code == 504 and "private" not in response.text
        assert receive.call_args.args[1] >= start + SYSTEM_OBSERVATION_SECONDS
        assert receive.call_args.args[2] == SYSTEM_OUTPUT_BYTES
        child.kill.assert_called_once()
        for name in CASES:
            response = client.post(f"/api/v1/system/{name}/observe")
            assert response.status_code == 503 and response.json()["error"]["code"] == "system_busy"
        spawn.assert_called_once()
    finally:
        child.poll.return_value = 0
    receive.side_effect = None
    receive.return_value = _read("clock")
    assert client.post("/api/v1/system/clock/observe").status_code == 200
    assert spawn.call_count == 2


@pytest.mark.parametrize("failure", ["timeout", "oversize", "denied"])
def test_disposable_child_limits_and_errors(wired, monkeypatch, failure):
    client, _, _ = wired

    def collect():
        if failure == "timeout":
            time.sleep(5)
        if failure == "denied":
            raise PermissionError("private")
        return {"private": "x" * SYSTEM_OUTPUT_BYTES}

    if failure == "timeout":
        monkeypatch.setattr(system, "SYSTEM_OBSERVATION_SECONDS", 0.1)
    monkeypatch.setattr(system_clock, "collect", collect)
    response = client.post("/api/v1/system/clock/observe")
    assert response.status_code == (504 if failure == "timeout" else 502)
    assert response.json()["error"]["code"] == ("timeout" if failure == "timeout" else "provider_error")
    assert "private" not in response.text
