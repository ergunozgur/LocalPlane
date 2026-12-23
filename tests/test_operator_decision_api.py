"""Browser decisions over HTTP. Real session, loaders and views; synthetic service boundary."""

import json
from dataclasses import replace
from unittest.mock import Mock, sentinel

import pytest

from localplane.backend.api import routes
from localplane.backend.changes import ApplyOutcome
from localplane.backend.db.repositories import ConfirmationRecord
from localplane.backend.runs import RunRefused
from tests.conftest import TEST_AUTHORIZATION
from tests.test_changes_api import API, ENDPOINT, planned, sysfs, wired  # noqa: F401
from tests.test_guard_api import wired as guarded  # noqa: F401
from tests.test_recovery_api import into_recovery

ORIGIN = f"http://{ENDPOINT}:8080"
REVISION = "If-Recovery-Revision"


def _browser(client):
    assert client.post(f"{API}/session").status_code == 200
    del client.headers["authorization"]
    client.headers["origin"] = ORIGIN
    return client


def _decision(run):
    return {
        "preview_id": run["preview"]["preview_id"],
        "expected_preview_digest": run["preview"]["preview_digest"],
        "accept_outcomes": True,
    }


def _spy(monkeypatch, context, method):
    spy = Mock()
    # The change engine is integrated independently. Never emulate its decisions here.
    monkeypatch.setattr(context.changes, method, spy, raising=False)
    return spy


def _assert_validation(response, location):
    assert response.status_code == 422, response.text
    issue = response.json()["detail"][0]
    assert issue["loc"][0] == location and issue["msg"] and issue["type"]


def test_session_and_explicit_json_are_required_before_loading_records(wired, monkeypatch):
    client = wired.client
    context = wired.app.state.context
    lookup = Mock(side_effect=AssertionError("unexpected record lookup"))
    monkeypatch.setattr(context.runs, "get", lookup)
    monkeypatch.setattr(context.changes, "get_change", lookup)
    recovery = {"expected_recovery_reason": "uncertain", "accept_outcomes": True}
    cases = (
        (f"{API}/network/interfaces/x/operator-intent", {
            "kind": "adopt", "observation_id": "obs", "expected_next_version": 1,
            "accept_outcomes": True,
        }, {}),
        (f"{API}/runs/x/operator-apply", {"preview_id": "p", "expected_preview_digest": "d",
                                       "accept_outcomes": True}, {}),
        (f"{API}/changes/x/recovery/operator-retry", recovery, {REVISION: "0"}),
        (f"{API}/changes/x/recovery/operator-release", recovery, {REVISION: "0"}),
    )
    for path, body, headers in cases:
        assert client.post(path, json=body, headers=headers).status_code == 401  # Bearer only
    _browser(client)
    for path, body, headers in cases:
        assert client.get(path).status_code == 405
        assert client.post(path, json=body, headers=headers | TEST_AUTHORIZATION).status_code == 401
        assert client.post(path, json=body, headers=headers | {"Authorization": ""}).status_code == 401
        assert client.post(path, json=body, headers=headers | {"Origin": "https://other.invalid"}).status_code == 403
        del client.headers["origin"]
        assert client.post(path, json=body, headers=headers).status_code == 403
        _assert_validation(client.post(path, json=body, headers=[
            *headers.items(), ("Origin", ORIGIN), ("Origin", "https://other.invalid")]), "header")
        client.headers["origin"] = ORIGIN
        for field in body:
            incomplete = dict(body)
            del incomplete[field]
            assert client.post(path, json=incomplete, headers=headers).status_code == 422
        for value in (False, None, "true", 1, 1.0, [], {}):
            _assert_validation(client.post(path, json=body | {"accept_outcomes": value},
                                           headers=headers), "body")
        for field in ("target", "command", "risks", "actor", "acknowledge_object", "force"):
            assert client.post(path, json=body | {field: "x"}, headers=headers).status_code == 422
        _assert_validation(client.post(path + "?target=x", json=body, headers=headers), "query")
        _assert_validation(client.post(path, json=body, headers=headers | {
            "If-Recovery-Confirmation": "legacy"}), "header")
        _assert_validation(client.post(path, content=json.dumps(body), headers=headers | {
            "Content-Type": "text/plain"}), "header")
        for prefix in ('"accept_outcomes":false,', '"note":1e400,'):
            _assert_validation(client.post(path, content="{" + prefix + json.dumps(body)[1:],
                                           headers=headers | {"Content-Type": "application/json"}), "body")
        if headers:
            for value in ("-1", "1.0", "x", "+1", "0, 0", "1e3"):
                _assert_validation(client.post(path, json=body, headers={REVISION: value}), "header")
            for invalid in ({}, [(REVISION, "0"), (REVISION, "1")]):
                _assert_validation(client.post(path, json=body, headers=invalid), "header")
    assert client.delete(f"{API}/session").status_code == 204
    for path, body, headers in cases:
        assert client.post(path, json=body, headers=headers).status_code == 401
    lookup.assert_not_called()


def test_apply_binds_the_review_even_when_the_path_may_be_interrupted(guarded, monkeypatch):
    guarded.observe()
    guarded.adopt()
    guarded.drift()
    run = guarded.plan()
    assert run["preview"]["protection"]["management_path"] == "on_management_path"
    assert run["preview"]["confirmation"]["method"] == "typed"
    assert run["preview"]["guard"]["availability"] == "available"
    client = _browser(guarded.client)
    context = guarded.app.state.context
    spy = _spy(monkeypatch, context, "operator_apply")
    record = context.runs.get(run["run_id"])
    url = f"{API}/runs/{record.run_id}/operator-apply"
    body = _decision(run)
    assert client.post(f"{API}/runs/missing/operator-apply", json=body).status_code == 404
    for field, code in (("preview_id", "confirmation_preview_mismatch"),
                        ("expected_preview_digest", "preview_digest_mismatch")):
        refused = client.post(url, json=body | {field: "other"})
        assert refused.status_code == 409 and refused.json()["error"]["code"] == code
    spy.assert_not_called()
    # Synthetic engine result: the API must not relabel this row using the preview method.
    grant = ConfirmationRecord(
        confirmation_id="choice", run_id=record.run_id, purpose="apply",
        preview_id=record.preview.preview_id, preview_digest=record.preview.preview_digest,
        digest_version=record.preview.digest_version, required_method="acknowledge",
        method="acknowledge", typed_statement=None, policy="operator-choice/1",
        source="authenticated_request", satisfied_at=record.created_at,
        consumed_at=record.created_at, consumed_by_attempt_id="attempt",
    )
    monkeypatch.setattr(context.changes, "confirmation_for", lambda _: grant)
    spy.return_value = ApplyOutcome(record, None)
    result = client.post(url, json=body)
    assert result.status_code == 200, result.text
    assert result.json()["run_id"] == record.run_id
    approval = result.json()["confirmation"]
    assert approval["consumed"] and approval["consumed_by_attempt_id"] == "attempt"
    assert approval["method"] == approval["required_method"] == "acknowledge"
    assert approval["policy"] == "operator-choice/1" and approval["typed_statement"] is None
    spy.assert_called_once_with(
        record, spy.call_args.args[1], preview_id=body["preview_id"],
        expected_preview_digest=body["expected_preview_digest"], systemd_lifecycle_context=None,
    )
    assert spy.call_args.args[1].resource_id == record.object_id
    assert not guarded.kernel.mutations and not guarded.timers.live


def test_no_other_operations_and_request_scoped_service_refusals(planned, monkeypatch):
    run = planned.plan()
    context = planned.app.state.context
    record = context.runs.get(run["run_id"])
    client = _browser(planned.client)
    spy = _spy(monkeypatch, context, "operator_apply")
    url = f"{API}/runs/{record.run_id}/operator-apply"
    for operation in ("docker.container.restart", "network.profile.ipv4_static", "unknown"):
        monkeypatch.setattr(context.runs, "get", Mock(return_value=replace(record, operation=operation)))
        assert client.post(url, json=_decision(run)).status_code == 400
    spy.assert_not_called()
    unit = replace(record, operation="systemd.service.restart")
    monkeypatch.setattr(context.runs, "get", Mock(return_value=unit))
    observe = Mock(return_value=sentinel.lifecycle)
    monkeypatch.setattr(context.systemd_lifecycle_context, "observe", observe)
    monkeypatch.setattr(routes, "request_connection_of", lambda request: request.client)
    spy.side_effect = RunRefused("execution_not_implemented", "Provider unavailable")
    result = client.post(url, json=_decision(run), headers={"X-Forwarded-For": "203.0.113.1"})
    assert result.status_code == 409
    assert result.json()["error"]["code"] == "execution_not_implemented"
    assert observe.call_args.kwargs["connection"] == ("192.0.2.130", 44321)
    assert observe.call_args.kwargs["management_path"] is spy.call_args.args[1]
    assert spy.call_args.kwargs["systemd_lifecycle_context"] is sentinel.lifecycle
    assert not planned.kernel.mutations


def test_a_lost_decision_reply_does_not_trigger_a_second_dispatch(planned, monkeypatch):
    run = planned.plan()
    client = _browser(planned.client)
    spy = _spy(monkeypatch, planned.app.state.context, "operator_apply")
    spy.side_effect = ConnectionError("reply lost")
    url = f"{API}/runs/{run['run_id']}"
    with pytest.raises(ConnectionError, match="reply lost"):
        client.post(url + "/operator-apply", json=_decision(run))
    assert client.get(url).status_code == 200
    spy.assert_called_once()


@pytest.mark.parametrize("action", ["retry", "release"])
def test_only_the_reviewed_hold_reaches_the_recovery_service(planned, action, monkeypatch):
    change = into_recovery(planned)
    client = _browser(planned.client)
    context = planned.app.state.context
    spy = _spy(monkeypatch, context, f"operator_{action}")
    record = context.changes.get_change(change["change_id"])
    url = f"{API}/changes/{record.change_id}/recovery/operator-{action}"
    revision = change["recovery"]["revision"]
    headers = {REVISION: str(revision)}
    body = {"expected_recovery_reason": change["recovery"]["reason"], "accept_outcomes": True}
    before = list(planned.kernel.mutations)
    if action == "release":
        body["note"] = "Hold no longer needed"
    else:
        assert client.post(url, headers=headers, json=body | {"note": "x"}).status_code == 422
    assert client.post(url.replace(record.change_id, "missing"), headers=headers, json=body).status_code == 404
    stale = client.post(url, headers={REVISION: str(revision + 1)}, json=body)
    assert stale.status_code == 409 and stale.json()["error"]["code"] == "recovery_revision_mismatch"
    wrong = client.post(url, headers=headers, json=body | {"expected_recovery_reason": "different"})
    assert wrong.status_code == 409 and wrong.json()["error"]["code"] == "recovery_reason_mismatch"
    with monkeypatch.context() as mismatch:
        run = context.runs.get(record.run_id)
        mismatch.setattr(context.runs, "get", Mock(return_value=replace(run, object_id="other")))
        changed = client.post(url, headers=headers, json=body)
        assert changed.status_code == 409 and changed.json()["error"]["code"] == "recovery_target_mismatch"
    spy.assert_not_called()
    spy.side_effect = RunRefused("object_write_locked", "Another write is in flight")
    busy = client.post(url, headers=headers, json=body)
    assert busy.status_code == 409 and busy.json()["error"]["code"] == "object_write_locked"
    spy.reset_mock(side_effect=True)
    result = client.post(url, headers=headers, json=body)
    assert result.status_code == 200, result.text
    assert result.json() == client.get(f"{API}/changes/{record.change_id}").json()
    assert result.json()["result"] == "recovery_required"
    kwargs = {"recovery_revision": revision, "expected_recovery_reason": record.recovery_reason}
    if action == "retry":
        spy.assert_called_once_with(record, spy.call_args.args[1], **kwargs, systemd_lifecycle_context=None)
    else:
        spy.assert_called_once_with(record, **kwargs, note=body["note"])
    assert planned.kernel.mutations == before
