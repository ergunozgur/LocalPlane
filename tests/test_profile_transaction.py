"""Stored synthetic inventory → editor → Run/Change → provider fault injection."""
from dataclasses import replace
from datetime import datetime, timedelta, timezone
import multiprocessing
import shutil
import sqlite3
from types import SimpleNamespace
from uuid import uuid4

import pytest

from localplane.agent.providers.linux_route import LinuxRouteProvider
from localplane.backend.api.profile_schemas import ProfileDraft, ProfileFields
from localplane.backend.api.views import change_view
from localplane.backend.changes import ChangeService
from localplane.backend.db.database import MIGRATIONS_DIR, open_database
from localplane.backend.domain.management_path import read_transport
from localplane.backend.domain.profile import Checkpoint, Reading
from localplane.backend.domain.runs import OperationType, plan_digest
from localplane.backend.ingest import Ingestor
from localplane.backend.management_path import ManagementPathService
from localplane.backend.operations import OPERATIONS, build_executors
from localplane.backend.profile_execution import require_free_target
from localplane.backend.profile_operation import OPERATION, ProfileOperation, ProfilePath, bind
from localplane.backend.runs import RunRefused, RunService
from localplane.protocol.diagnostic_policy import LoadedDiagnosticPolicy
from tests.conftest import FakeRouteQuery, netlink_route
from tests.test_network_profile import HOST, UUID, rig, refresh, variant


def now():
    return datetime.now(timezone.utc)


def test_upgrade_preserves_existing_change_and_authority(tmp_path, monkeypatch):
    from localplane.backend.config import Settings
    from tests.conftest import AuthenticatedTestClient, create_authenticated_app
    from tests.test_docker import _seed_a_pre_docker_store

    staged = tmp_path / "migrations"
    staged.mkdir()
    file = tmp_path / "legacy.db"
    for version in (7, 16):
        for source in MIGRATIONS_DIR.glob("*.sql"):
            if int(source.name[:4]) <= version:
                shutil.copy(source, staged)
        db = open_database(file, staged)
        if version == 7:
            _seed_a_pre_docker_store(db)
            db.close()
    tables = ("runs", "run_previews", "changes", "run_confirmations", "run_checkpoints")
    before = {name: dict(db.query_one(f"SELECT * FROM {name}")) for name in tables}
    triggers = {row[0] for row in db.query("SELECT name FROM sqlite_master WHERE type='trigger'")}
    db.close()
    upgraded = open_database(file)
    try:
        before["run_previews"]["profile_plan"] = None
        assert {name: dict(upgraded.query_one(f"SELECT * FROM {name}")) for name in tables} == before
        assert triggers <= {row[0] for row in upgraded.query("SELECT name FROM sqlite_master WHERE type='trigger'")}
        assert not upgraded.query("PRAGMA foreign_key_check")
        assert upgraded.query_one("PRAGMA integrity_check")[0] == "ok"

        # A NULL profile plan must still be readable as the original MTU operation.
        monkeypatch.setattr("localplane.backend.app.load_diagnostic_policy", lambda: LoadedDiagnosticPolicy("missing", None))
        settings = Settings(file, tmp_path / "unused.sock", 1, 60, "WARNING", False)
        with AuthenticatedTestClient(create_authenticated_app(settings, upgraded)) as client:
            response = client.get("/api/v1/runs/run")
            assert response.status_code == 200
            run = response.json()
            assert run["operation"] == "network.interface.reconcile_mtu"
            assert run["preview"]["what"]["field"] == "mtu"
            assert run["confirmation"]["consumed"] is True
            assert run["confirmation"]["source"] == "unauthenticated_request"
            assert run["change"]["result"] == "succeeded"
    finally:
        upgraded.close()


class Crash(BaseException):
    pass


class Transport:
    """Only the external calls are simulated. No attempt state or decisions here."""
    fault = None
    authorized_now = True

    def __init__(self, plan):
        self.calls = []
        self.state = Reading(target=plan.target, revision=plan.revision, generation=plan.generation,
                             saved=plan.before, applied=plan.before, remainder="a"*64,
                             observed_at=now(), checkpoint=None)
        self.original = self.state

    def update(self, **changes):
        self.state = self.state.model_copy(update=changes)

    def authorized(self, profile):
        return self.authorized_now

    def read(self, target):
        if self.fault == "rollback_unavailable" and "rollback" in self.calls:
            raise TimeoutError
        if self.fault == "crash_after_save" and self.calls == ["checkpoint", "save"]:
            raise Crash
        if self.fault != "stale":
            self.update(observed_at=now())
        return self.state

    def checkpoint(self, expected, seconds):
        assert self.state == expected and seconds == 60
        self.calls.append("checkpoint")
        start = now()
        lease = Checkpoint(owner=expected.target.owner, device=expected.target.device,
                           checkpoint="/org/freedesktop/NetworkManager/Checkpoint/7",
                           seconds=seconds, created=start, expires=start + timedelta(seconds=seconds))
        self.update(checkpoint=lease)
        if self.fault == "arm":
            raise TimeoutError
        if self.fault == "arm_crash":
            raise Crash
        if self.fault == "zero":
            return lease.model_copy(update={"seconds": 0})
        if self.fault == "short":
            return lease.model_copy(update={"expires": start + timedelta(seconds=1)})
        if self.fault == "arm_race":
            self.update(generation=33)
        if self.fault == "wrong_scope":
            return lease.model_copy(update={"device": lease.device + "1"})
        return lease

    def save(self, expected, profile, path, dispatch):
        assert expected == self.state and expected.checkpoint and expected.revision == 22
        self.calls.append("save")
        self.update(saved=profile.after, revision=23)
        if self.fault == "save":
            raise TimeoutError("do-not-copy")
        if self.fault == "crash_save":
            raise Crash
        if self.fault == "version_race":
            self.update(generation=11)
        if self.fault == "partial":
            self.update(saved=profile.before)
        return True

    def reapply(self, expected, profile, path, dispatch):
        assert self.state == expected and expected.generation == self.original.generation and expected.revision == 23
        self.calls.append("reapply")
        if self.fault == "reject":
            return False
        self.update(applied=profile.after, generation=expected.generation + 1)
        if self.fault == "reapply":
            raise TimeoutError
        if self.fault == "applied":
            self.update(applied=profile.before)
        return True

    def prepare_destroy(self, expected):
        from contextlib import nullcontext
        return nullcontext(lambda: self._destroy(expected))

    def _destroy(self, expected):
        assert expected == self.state and expected.checkpoint
        self.calls.append("destroy")
        self.update(checkpoint=None)
        if self.fault == "crash_keep":
            raise Crash
        if self.fault == "destroy":
            raise TimeoutError
        return True

    def rollback(self, expected):
        assert expected == self.state and expected.checkpoint
        self.calls.append("rollback")
        self.update(applied=self.original.applied, checkpoint=None, generation=11)
        if self.fault != "device_only":
            self.update(saved=self.original.saved, revision=24)
        if self.fault == "saved_only":
            self.update(applied=expected.applied)
        if self.fault == "replaced":
            self.update(target=expected.target.model_copy(update={"active": expected.target.active + "1"}))
        if self.fault == "same_generation":
            self.update(generation=expected.generation)
        if self.fault == "rollback":
            raise TimeoutError
        device = expected.target.device
        if self.fault == "mixed_devices":
            return {device: 0, device + "1": 1}
        if self.fault == "other_device":
            return {device + "1": 0}
        if self.fault == "boolean":
            return {device: False}
        return {device: 1 if self.fault == "device_error" else 0}


POLICY = LoadedDiagnosticPolicy("missing", None)
NEW = "192.0.2.4"


def observe_interface(db, record, address=NEW, prefix=24, *, external=False, uuid=UUID):
    ingestor = Ingestor(db)
    stamp = now().isoformat()
    common = dict(host_id=HOST, capability="network.observe", provider="fixture", provider_version="1",
                  sweep_id=uuid4().hex, received_at=stamp)
    ingestor.sweeps.insert(dict(**common, agent_instance_id="agent", status="ok", started_at=stamp,
                                completed_at=stamp, object_count=1))
    ingestor.sweeps.insert_observation(dict(
        **common, observation_id=uuid4().hex, object_id=record.object_id, observed_at=stamp,
        method="fixture", fidelity="complete", health_state="unknown", health_reason="fixture",
        facts={**record.observation.facts, "addresses": [{"address": address, "prefix_length": prefix}]}))
    sweep = common["sweep_id"]
    ingestor.provider_readings.insert(dict(
        provider_observation_id=uuid4().hex, sweep_id=sweep, host_id=HOST, provider="networkmanager",
        source="networkmanager.devices", status="ok", method="fixture", provider_version="1.46.0",
        observed_at=stamp, received_at=stamp,
        records=[{"device": "eth0", "state": "connected", "external": external, "connection_uuid": uuid}]))
    for provider, source in [("docker", "docker.networks"), ("tailscale", "tailscale.status")]:
        ingestor.provider_readings.insert(dict(
            provider_observation_id=uuid4().hex, sweep_id=sweep, host_id=HOST, provider=provider,
            source=source, status="absent", reason="absent", method="fixture",
            observed_at=stamp, received_at=stamp))


def path(db, target, local=NEW, index=2, *, origin=HOST, substitute=None):
    peer = "198.51.100.10"
    query = FakeRouteQuery(replies={peer: netlink_route(
        destination=peer, preferred_source=local, oif_index=index)})
    route = LinuxRouteProvider(query=query).observe_route(peer).as_dict()
    reply = {"agent_instance_id": "agent", "route": route}
    if origin is not None:
        reply["host_id"] = origin

    def observe_route(destination):
        assert destination == peer
        return reply

    paths = ManagementPathService(db, SimpleNamespace(observe_route=observe_route), 60)
    verdict = paths.observe(target.host, read_transport(peer, local))
    if substitute == "other-route":
        route["route"]["oif_index"] = index + 1
    elif substitute == "other-type":
        route["route"]["route_type"] = "unreachable"
    return ProfilePath.from_reply(paths, verdict, reply)


def engine(db, plan, provider):
    context = SimpleNamespace(ingestor=Ingestor(db), database=db, settings=SimpleNamespace(freshness_ttl_s=60),
                              management_path=ManagementPathService(db, SimpleNamespace(), 60))
    runs = RunService(db, 60, {**OPERATIONS, OPERATION: ProfileOperation(context, POLICY, plan.target)})
    return runs, ChangeService(db, runs, {}, profile_transport=provider)


@pytest.fixture
def case(rig, tmp_path, monkeypatch, request):
    client, base, bus, db, calls = rig
    original = bus.settings

    def settings(*args):
        raw = original(*args)
        raw["ipv4"]["never-default"] = variant(False)
        return raw

    monkeypatch.setattr(bus, "settings", settings)
    if hasattr(request, "param"):
        applied = bus.applied
        monkeypatch.setattr(bus, "applied", lambda *args: (applied(*args)[0], request.param))
    ctx = client.app.state.context
    initial = ctx.ingestor.objects.get(base.split("/")[-2])
    observe_interface(db, initial, "192.0.2.9")
    ctx.ingestor.agents.replace_capabilities("agent", [dict(
        capability=str(OPERATION), status="available", mutating=True, version="1",
        discovered_at=now().isoformat(), summary="fixture")])
    snapshot = refresh(client, base)
    record = ctx.ingestor.objects.get(snapshot["object_id"])
    draft = ProfileDraft(digest=snapshot["profile_editor"]["digest"], family="ipv4", changes=ProfileFields(
        method="manual", addresses=[NEW + "/24"], gateway="192.0.2.1", route_metric=100,
        ignore_auto_dns=True, dns_servers=["192.0.2.53"]))
    comparison = client.post(base + "/profile/preview", json=draft.model_dump()).json()
    assert comparison["execution"] == "unavailable" and OPERATION not in ctx.runs.operations
    plan = bind(ctx, record, POLICY, draft)
    provider = Transport(plan)
    runs, service = engine(db, plan, provider)
    old = path(db, plan.target, "192.0.2.9")
    outcome = runs.create(OPERATION, record, old, profile=plan)
    run = outcome.run
    assert not outcome.validity.stale and runs.published_plan(run).change == plan
    assert not outcome.plan.guard.available and outcome.plan.execution.eligibility == "profile_checkpoint"
    assert plan_digest(runs.published_plan(run)) == run.preview.preview_digest
    confirmation = dict(preview_id=run.preview.preview_id, expected_preview_digest=run.preview.preview_digest,
                        acknowledge=True, acknowledge_object="eth0", management_path=old)
    return SimpleNamespace(db=db, client=client, base=base, service=service, runs=runs, run=run,
                           record=record, provider=provider, plan=plan, old=old, confirmation=confirmation,
                           file=tmp_path / "fixture.db", digest=run.preview.preview_digest)


def begin(c):
    c.service.confirm(c.run, **c.confirmation)
    return c.service.apply(c.run, c.old)


def test_profile_plan_cannot_substitute_a_different_target(case):
    c = case
    # Even a valid, bound profile is not a retained MTU intent.
    assert c.record.active_intent_id is None
    with pytest.raises(RunRefused) as refused:
        c.runs.create(OperationType.NETWORK_INTERFACE_RECONCILE_MTU, c.record, c.old, profile=c.plan)
    assert refused.value.code == "not_managed"

    target = c.plan.target.model_copy(update={"object_id": "another-object"})
    other = c.plan.model_copy(update={"target": target})
    with pytest.raises(RunRefused) as refused:
        c.runs.create(OPERATION, c.record, c.old, profile=other)
    assert refused.value.code == "profile_not_authorized"
    assert [r["run_id"] for r in c.db.query("SELECT run_id FROM runs")] == [c.run.run_id]
    assert not c.provider.calls


def test_production_cannot_request_or_apply_even_a_confirmed_internal_plan(case):
    c = case
    assert c.client.get("/api/v1/status").json()["database"]["schema_versions"] == list(range(1, 22))
    assert OPERATION not in build_executors(object(), object(), object())
    runs = "/api/v1/runs"
    response = c.client.post(runs, json={"operation": {"type": OPERATION, "object_id": c.record.object_id}})
    assert response.status_code == 422
    assert [r["run_id"] for r in c.db.query("SELECT run_id FROM runs")] == [c.run.run_id]
    stored = c.client.get(f"{runs}/{c.run.run_id}").json()
    assert stored["operation"] == OPERATION and stored["preview"]["what"]["kind"] == "profile"
    assert stored["preview"]["validity"]["state"] == "stale"
    response = c.client.post(f"{runs}/{c.run.run_id}/confirm", json={
        key: value for key, value in c.confirmation.items() if key != "management_path"
    })
    assert response.status_code == 409 and response.json()["error"]["code"] == "preview_stale"
    assert c.service.confirmation_for(c.run.run_id) is None
    c.service.confirm(c.run, **c.confirmation)
    response = c.client.post(f"{runs}/{c.run.run_id}/apply")
    assert response.status_code == 409 and response.json()["error"]["code"] == "execution_not_implemented"
    assert not c.service.confirmation_for(c.run.run_id).consumed
    assert c.service.change_for_run(c.run.run_id) is None
    assert c.service.lock_for(c.run.run_id) is None and not c.provider.calls


def test_production_keep_cannot_settle_an_internal_profile_checkpoint(case):
    c = case
    begin(c)
    response = c.client.post(f"/api/v1/runs/{c.run.run_id}/guard/keep", json={"acknowledge": True})
    assert response.status_code == 409 and response.json()["error"]["code"] == "execution_not_implemented"
    assert c.runs.get(c.run.run_id).state == "guarded" and c.service.lock_for(c.run.run_id)
    assert c.provider.calls == ["checkpoint", "save", "reapply"]


@pytest.mark.parametrize("stage", ["apply", "keep"])
@pytest.mark.parametrize("origin", [None, "host_" + "2" * 32, "store-only", "other-route", "other-type", "other-proof"])
def test_route_reply_must_identify_the_profile_host(case, stage, origin):
    c = case
    c.service.confirm(c.run, **c.confirmation)
    if stage == "keep":
        c.service.apply(c.run, c.old)
        observe_interface(c.db, c.record)
    local = NEW if stage == "keep" else "192.0.2.9"
    checked = origin in ("store-only", "other-route", "other-type", "other-proof")
    verdict = path(c.db, c.plan.target, local, origin=HOST if checked else origin,
                   substitute=origin)
    if origin == "store-only":
        verdict = c.client.app.state.context.management_path.assess(
            c.plan.target.host, read_transport("198.51.100.10", local))
    if origin == "other-proof":
        verdict = replace(verdict, reply_host="host_" + "2" * 32)
    # Even a confirmed stored route is insufficient without the original matching reply.
    assert verdict.confirmed == checked
    if stage == "apply":
        with pytest.raises(RunRefused) as refused:
            c.runs.create(OPERATION, c.record, verdict, profile=c.plan)
        assert refused.value.code == "management_path_unproven"
    with pytest.raises(RunRefused) as refused:
        if stage == "keep":
            c.service.guard_keep(c.run, verdict, acknowledge=True, expected_preview_digest=c.digest)
        else:
            c.service.apply(c.run, verdict)
    if stage == "keep":
        assert refused.value.code == "profile_evidence_unproven"
        assert c.provider.calls == ["checkpoint", "save", "reapply"]
        assert c.service.lock_for(c.run.run_id) and c.runs.get(c.run.run_id).state == "guarded"
    else:
        assert refused.value.code == "preview_stale"
        assert not c.provider.calls and c.service.change_for_run(c.run.run_id) is None
        assert not c.service.confirmation_for(c.run.run_id).consumed


def restart_without_provider(file):
    db = open_database(file)
    try:
        runs = RunService(db, 60, OPERATIONS)
        service = ChangeService(db, runs, {})
        service.settle_interrupted_guards()
        service.settle_interrupted()
    finally:
        db.close()


@pytest.mark.parametrize("stage", ["arm_crash", "crash_after_save", "crash_keep"])
def test_fresh_process_without_provider_never_replays(case, stage):
    c = case
    c.provider.fault = stage
    with pytest.raises(Crash):
        begin(c)
        observe_interface(c.db, c.record)
        c.service.guard_keep(c.run, path(c.db, c.plan.target), acknowledge=True,
                             expected_preview_digest=c.digest)
    process = multiprocessing.get_context("spawn").Process(target=restart_without_provider, args=(c.file,))
    process.start()
    process.join(60)
    assert process.exitcode == 0
    assert c.runs.get(c.run.run_id).state == ("failed" if stage == "arm_crash" else "recovery_required")
    assert c.service.lock_for(c.run.run_id)
    with pytest.raises(RunRefused):
        c.service.apply(c.run, c.old)
    assert c.provider.calls.count("checkpoint") == 1
    assert c.provider.calls.count("destroy") == int(stage == "crash_keep")


@pytest.mark.parametrize("case", [9, 2**63], indirect=True)
def test_editor_to_keep_after_reopen(case):
    c = case
    result = begin(c)
    assert result.run.state == "guarded" and result.change.verification_outcome == "verified"
    assert c.provider.state.generation == c.plan.generation + 1
    assert c.service.lock_for(c.run.run_id)
    assert result.change.execution_correlation["seconds"] == 60
    with pytest.raises(sqlite3.IntegrityError):
        c.db.execute("UPDATE run_previews SET profile_plan = '{}'")
    with pytest.raises(sqlite3.IntegrityError):
        c.db.execute("UPDATE changes SET result = 'succeeded'")
    db = open_database(c.file)
    try:
        runs, service = engine(db, c.plan, c.provider)
        assert not service.settle_interrupted()
        run = runs.get(c.run.run_id)
        assert runs.published_plan(run).change == c.plan
        observe_interface(db, c.record)
        new = path(db, c.plan.target)
        result = service.guard_keep(run, new, acknowledge=True, expected_preview_digest=c.digest)
        assert result.run.state == result.change.result == "succeeded"
        assert service.lock_for(run.run_id) is None
        with pytest.raises(RunRefused):
            service.guard_keep(run, new, acknowledge=True, expected_preview_digest=c.digest)
        assert c.provider.calls == ["checkpoint", "save", "reapply", "destroy"]
        assert "do-not-copy" not in "\n".join(db.connection.iterdump())
    finally:
        db.close()


@pytest.mark.parametrize("fault", ["save", "crash_save", "crash_after_save", "partial", "version_race",
                                   "reapply", "reject", "applied"])
def test_interrupted_change_retains_exact_hold(case, fault):
    c = case
    c.provider.fault = fault
    other = c.runs.create(OPERATION, c.record, c.old, profile=c.plan).run
    if fault.startswith("crash"):
        with pytest.raises(Crash):
            begin(c)
    else:
        assert begin(c).run.state == "recovery_required"
    db = open_database(c.file)
    try:
        runs, service = engine(db, c.plan, c.provider)
        service.settle_interrupted()
        assert service.settle_interrupted() == []
        change = service.change_for_run(c.run.run_id)
        assert change.result == "recovery_required"
        assert change.mutation_outcome == ("write_unknown" if fault in ("save", "crash_save") else "written")
        assert service.recovery_hold(change).unresolved
        assert service.lock_for(c.run.run_id).object_id == c.record.object_id
        for candidate in (c.run, other):
            with pytest.raises(RunRefused):
                service.apply(candidate, c.old)
        assert c.provider.calls == ["checkpoint", "save"] + (
            ["reapply"] if fault in ("reapply", "reject", "applied") else [])
        assert "do-not-copy" not in str(service.transcript(c.run.run_id))
    finally:
        db.close()


@pytest.mark.parametrize("fault", ["arm", "arm_race", "wrong_scope", "zero", "short", "owner", "device", "active",
                                   "settings", "uuid", "revision", "generation", "stale", "auth",
                                   "refresh", "path", "capability"])
def test_no_stale_dispatch(case, fault):
    c = case
    c.service.confirm(c.run, **c.confirmation)
    p = c.provider
    p.fault = fault
    if fault in ("owner", "device", "active", "settings", "uuid"):
        p.update(target=p.state.target.model_copy(update={fault: "replaced"}))
    if fault in ("revision", "generation"):
        p.update(**{fault: 42})
    if fault == "auth":
        p.authorized_now = False
    if fault == "refresh":
        refresh(c.client, c.base)
    if fault == "capability":
        Ingestor(c.db).agents.replace_capabilities("agent", [])
    with pytest.raises(RunRefused):
        c.service.apply(c.run, path(c.db, c.plan.target, index=3) if fault == "path" else c.old)
    assert c.service.change_for_run(c.run.run_id) is None
    assert p.calls == (["checkpoint"] if fault in ("arm", "arm_race", "wrong_scope", "zero", "short") else [])
    assert bool(c.service.lock_for(c.run.run_id)) == bool(p.calls)


@pytest.mark.parametrize("fault", ["wrong_object", "digest", "missing_digest", "acknowledge"])
def test_exact_confirmation(case, fault):
    c = case
    changes = {"wrong_object": {"acknowledge_object": "eth1"}, "digest": {"expected_preview_digest": "x"},
               "missing_digest": {"expected_preview_digest": None}, "acknowledge": {"acknowledge": False}}
    with pytest.raises(RunRefused):
        c.service.confirm(c.run, **(c.confirmation | changes[fault]))
    with pytest.raises(RunRefused):
        c.service.apply(c.run, c.old)
    assert not c.provider.calls


@pytest.mark.parametrize("fault", ["old_path", "other_path", "wrong_prefix", "generation", "saved", "applied", "remainder",
                                   "expired", "lost", "auth", "digest", "acknowledge", "destroy"])
def test_keep_cannot_infer_connectivity_or_lease(case, fault):
    c = case
    premature = c.old
    begin(c)
    p = c.provider
    p.fault = fault
    observe_interface(c.db, c.record, prefix=25 if fault == "wrong_prefix" else 24)
    new = path(c.db, c.plan.target, "192.0.2.9" if fault == "other_path" else NEW)
    if fault in ("saved", "applied"):
        p.update(**{fault: c.plan.before})
    if fault == "generation":
        p.update(generation=12)
    if fault == "remainder":
        p.update(remainder="b"*64)
    if fault == "expired":
        p.update(checkpoint=p.state.checkpoint.model_copy(update={"expires": now() - timedelta(seconds=1)}))
    if fault == "lost":
        p.update(checkpoint=None)
    if fault == "auth":
        p.authorized_now = False

    def keep():
        return c.service.guard_keep(c.run, premature if fault == "old_path" else new,
                                    acknowledge=fault != "acknowledge",
                                    expected_preview_digest="bad" if fault == "digest" else c.digest)

    if fault in ("expired", "lost", "saved", "generation", "applied", "remainder", "destroy"):
        outcome = keep()
        assert outcome.run.state == "recovery_required"
        assert not change_view(outcome.change, object_name="eth0").recovery.available_actions
    with pytest.raises(RunRefused):
        keep()
    assert p.calls.count("destroy") == int(fault == "destroy")
    assert not c.service.settle_interrupted()
    assert c.service.lock_for(c.run.run_id)


@pytest.mark.parametrize("fault", [
    None, "device_only", "saved_only", "replaced", "same_generation",
    "device_error", "mixed_devices", "other_device", "boolean", "rollback", "rollback_unavailable",
])
def test_rollback_requires_per_device_and_both_layers(case, fault):
    c = case
    begin(c)
    c.provider.fault = fault
    result = c.service.profile_rollback(c.run, expected_preview_digest=c.digest)
    assert result.run.state == ("rolled_back" if fault is None else "recovery_required")
    events = c.service.events.for_change(result.change.change_id)
    proofs = [e.detail for e in events if e.event == "rollback_verification_result"]
    if fault in ("device_error", "mixed_devices", "other_device", "boolean", "rollback"):
        assert result.change.rollback_outcome == "write_unknown"
        assert result.change.recovery_reason == "rollback_write_unknown" and not proofs
    elif fault in ("rollback_unavailable", "replaced"):
        assert result.change.recovery_reason == "rollback_verification_unavailable"
        assert proofs == [{"verified": False, "reading": None}]
    else:
        assert proofs == [{"verified": fault is None, "reading": c.provider.state.model_dump(mode="json")}]
        if fault is None:
            assert result.change.rollback_verification_outcome == "verified"
            assert c.provider.state.saved == c.provider.state.applied == c.plan.before
            assert c.provider.state.checkpoint is None
        else:
            assert result.change.recovery_reason == "rollback_verification_failed"
            assert "fresh versions" in change_view(result.change, object_name="eth0").recovery.unknown[0]
    assert bool(c.service.lock_for(c.run.run_id)) == bool(fault)
    with pytest.raises(RunRefused):
        c.service.profile_rollback(c.run, expected_preview_digest=c.digest)
    assert c.provider.calls == ["checkpoint", "save", "reapply", "rollback"]


def test_mismatched_restore_cannot_be_unlocked_by_restart_or_scalar_recovery(case):
    c = case
    begin(c)
    c.provider.fault = "device_only"
    change = c.service.profile_rollback(c.run, expected_preview_digest=c.digest).change
    restart_without_provider(c.file)
    path = f"/api/v1/changes/{change.change_id}"
    recovery = c.client.get(path).json()["recovery"]
    assert recovery["object_write_locked"] and not recovery["available_actions"]
    response = c.client.post(path + "/recovery/resolve", json={
        "acknowledge": True, "acknowledge_object": "eth0",
    })
    assert response.status_code == 409 and response.json()["error"]["code"] == "profile_recovery_required"
    assert c.service.lock_for(c.run.run_id) and c.service.recovery_hold(change).unresolved
    assert c.provider.calls == ["checkpoint", "save", "reapply", "rollback"]


@pytest.mark.parametrize("keep", [True, False])
@pytest.mark.parametrize("conflict", [{"external": True}, {"uuid": "11111111-2222-4333-8444-555555555556"}])
def test_settlement_refuses_changed_inventory_owner(case, keep, conflict):
    c = case
    begin(c)
    observe_interface(c.db, c.record, **conflict)
    with pytest.raises(RunRefused):
        if keep:
            c.service.guard_keep(c.run, path(c.db, c.plan.target), acknowledge=True,
                                 expected_preview_digest=c.digest)
        else:
            c.service.profile_rollback(c.run, expected_preview_digest=c.digest)
    assert c.provider.calls == ["checkpoint", "save", "reapply"]
    assert c.service.lock_for(c.run.run_id)


def test_revocation_after_boundary_does_not_invent_save(case):
    c = case
    c.provider.authorized = lambda _: c.service.change_for_run(c.run.run_id) is None
    result = begin(c)
    assert result.change.mutation_outcome == "not_written" and result.run.host_effect == "none"
    assert c.provider.calls == ["checkpoint"] and c.service.lock_for(c.run.run_id)


def test_profile_hold_conflicts_with_same_device_field_not_unrelated_devices(case):
    c = case
    begin(c)
    field_run = SimpleNamespace(host_id=c.run.host_id, object_id=c.run.object_id,
                                operation="network.interface.reconcile_mtu")
    with pytest.raises(RunRefused) as refused:
        require_free_target(c.db, field_run)
    assert refused.value.code == "object_write_locked"
    field_run.object_id = "other"
    require_free_target(c.db, field_run)


def test_flag_alone_cannot_claim_restoration(case):
    c = case
    change = begin(c).change
    c.service.events.append(event_id=uuid4().hex, run_id=c.run.run_id, change_id=change.change_id,
                            event="rollback_verification_result", detail={"verified": True},
                            occurred_at=now().isoformat())
    with pytest.raises(sqlite3.IntegrityError, match="durable verification"):
        c.db.execute("UPDATE changes SET rollback_verification_outcome='verified', result='rolled_back'")


@pytest.mark.parametrize("stage", ["authorization", "dispatch"])
def test_expiry_during_rollback_claim(case, monkeypatch, stage):
    from localplane.backend import profile_execution

    c = case
    begin(c)
    deadline = c.provider.state.checkpoint.expires

    def authorize(_):
        if stage == "authorization":
            monkeypatch.setattr(profile_execution, "_now", lambda: deadline)
        return True

    step = c.service._step

    def expire_after_marker(run_id, event, **kwargs):
        step(run_id, event, **kwargs)
        if event == "rollback_mutation_dispatched":
            monkeypatch.setattr(profile_execution, "_now", lambda: deadline)

    monkeypatch.setattr(c.provider, "authorized", authorize)
    monkeypatch.setattr(c.service, "_step", expire_after_marker)
    result = c.service.profile_rollback(c.run, expected_preview_digest=c.digest)
    assert result.run.state == "recovery_required" and c.service.lock_for(c.run.run_id)
    assert result.change.rollback_outcome == ("not_written" if stage == "dispatch" else None)
    assert "rollback" not in c.provider.calls
