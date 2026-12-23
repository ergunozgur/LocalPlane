"""Store-only history through the authenticated routes, with no agent or startup sweep."""

import pytest

from localplane.backend.config import Settings
from localplane.backend.domain.runs import REACHABLE_RUN_STATES
from tests.conftest import AuthenticatedTestClient, create_authenticated_app
from tests.test_runs import _seed_a_published_plan

RUNS = "/api/v1/history/runs"
CHANGES = "/api/v1/history/changes"
TIME = "2026-01-01T10:00:00Z"


@pytest.fixture
def history(database, tmp_path):
    settings = Settings(database.path, tmp_path / "unused.sock", 1, 60, "WARNING", False)
    with AuthenticatedTestClient(create_authenticated_app(settings, database)) as client:
        _seed_a_published_plan(database)
        # Replace the migration fixture's non-date timestamp with dated attempts below.
        database.execute("DELETE FROM runs WHERE run_id = 'run_legacy'")
        yield client


def attempt(db, key, *, risk="low", operation="systemd.service.restart", change_op=None,
            preview_op=None, cancelled=False):
    preview = dict(db.query_one("SELECT * FROM run_previews WHERE preview_id = 'prv_legacy'"))
    preview.update(
        preview_id=f"p{key}", preview_digest=f"sha256:{key}", operation=preview_op or operation,
        change_kind="action", action="restart", observed_state="active", expected_state="active",
        field=None, value_type=None, current_value=None, desired_value=None, intent_id=None,
        intent_version=None, intent_capability=None, intent_provider=None, risk_tier=risk,
        published_at=TIME,
    )
    if preview["operation"].startswith("systemd."):
        preview.update(authorization_assessment="{}", lifecycle_context="{}")
    db.execute(
        f"INSERT INTO run_previews ({','.join(preview)}) VALUES ({','.join('?' for _ in preview)})",
        tuple(preview.values()),
    )
    db.execute(
        "INSERT INTO runs (run_id,host_id,object_id,operation,state,preview_id,host_effect,"
        "created_at,cancelled_at) VALUES (?,'h','o',?,?,?,?,?,?)",
        (f"r{key}", operation, "cancelled" if cancelled else "failed", f"p{key}", "none",
         TIME, TIME if cancelled else None),
    )
    if cancelled:
        return
    db.execute(
        "INSERT INTO run_confirmations (confirmation_id,run_id,purpose,preview_id,preview_digest,"
        "digest_version,required_method,method,policy,source,satisfied_at,consumed_at) "
        "VALUES (?,?,'apply',?,?,1,'acknowledge','acknowledge','p','authenticated_request',?,?)",
        (f"g{key}", f"r{key}", f"p{key}", f"sha256:{key}", TIME, TIME),
    )
    db.execute(
        "INSERT INTO changes (change_id,run_id,preview_id,host_id,object_id,operation,change_kind,"
        "action,observed_state,expected_state,created_at,apply_attempt_id,mutation_outcome,result) "
        "VALUES (?,?,?,'h','o',?,'action','restart','active','active',?,?,'not_written','failed')",
        (f"c{key}", f"r{key}", f"p{key}", change_op or operation, TIME, f"a{key}"),
    )


def test_filters_precede_cap_on_both_lists_without_per_row_reads(history, database):
    with database.transaction():
        attempt(database, "old", risk="high", operation="docker.container.restart")
        for i in range(101):
            attempt(database, i)
    written = database.connection.total_changes
    for path, name, key, outcome in (
        (RUNS, "runs", "run_id", "state"), (CHANGES, "changes", "change_id", "result"),
    ):
        queries = []
        database.connection.set_trace_callback(queries.append)
        try:
            page = history.get(path).json()
        finally:
            database.connection.set_trace_callback(None)
        assert len(queries) == 2  # host identity and one bounded history projection
        assert page["total_count"] == 102
        assert len(page[name]) == 100
        assert page[name][0][key] == name[0] + "100"
        assert {row["risk_tier"] for row in page[name]} == {"low"}
        params = {"domain": "docker", "risk": "medium_or_higher", outcome: "failed", "limit": 1}
        match = history.get(path, params=params).json()
        assert match["total_count"] == 1
        assert match[name][0]["risk_tier"] == "high"
        assert match[name][0]["run_id"] == "rold"
        assert match[name][0]["change_id"] == "cold"
        for field, value in (("domain", "network"), ("risk", "medium"), (outcome, "succeeded")):
            assert history.get(path, params=params | {field: value}).json()["total_count"] == 0
    assert database.connection.total_changes == written


def test_mismatched_history_remains_visible_without_borrowed_risk(history, database):
    attempt(database, 1, change_op="docker.container.restart")
    attempt(database, 2, preview_op="docker.container.restart")
    attempt(database, 3, cancelled=True, risk="medium")
    changes = history.get(CHANGES + "?risk=unknown").json()["changes"]
    assert [(c["run_id"], c["risk_tier"]) for c in changes] == [("r2", None), (None, None)]
    assert history.get(CHANGES + "?risk=low").json()["total_count"] == 0
    assert history.get(RUNS + "?risk=unknown").json()["runs"][0]["run_id"] == "r2"
    assert history.get(RUNS + "?risk=low").json()["runs"][0]["change_id"] is None
    cancelled = history.get(RUNS + "?state=cancelled&risk=medium_or_higher").json()["runs"]
    assert [(r["run_id"], r["change_id"]) for r in cancelled] == [("r3", None)]


def test_legacy_published_tier_is_not_reassessed(history, database):
    database.execute(
        "INSERT INTO runs (run_id,host_id,object_id,operation,state,preview_id,created_at) "
        "VALUES ('old','h','o','network.interface.reconcile_mtu','preview','prv_legacy',?)", (TIME,),
    )
    page = history.get(RUNS + "?domain=network&risk=medium").json()
    assert page["total_count"] == 1
    assert page["runs"][0]["run_id"] == "old"
    assert page["runs"][0]["object_name"] == "eth0"
    assert page["runs"][0]["risk_tier"] == "medium"
    assert history.get(RUNS + "?risk=low").json()["total_count"] == 0


def test_release_is_not_success_and_does_not_change_original_evidence(history, database):
    attempt(database, 1)
    database.execute("INSERT INTO object_write_locks VALUES ('lock','h','o','service','r1',?)", (TIME,))
    database.execute(
        "UPDATE changes SET result='recovery_required', recovery_reason='write_unknown_unverified',"
        "dispatch_began_at=?, mutation_outcome='write_unknown', host_effect='write_unknown',"
        "verification_outcome='observation_unavailable'", (TIME,),
    )
    query = CHANGES + "?result=recovery_required&mutation=write_unknown&verification=observation_unavailable"
    assert history.get(query + "&recovery=unresolved").json()["total_count"] == 1
    assert history.get(CHANGES + "?verification=verified").json()["total_count"] == 0
    database.execute(
        "INSERT INTO change_recovery_attempts (attempt_id,change_id,run_id,host_id,object_id,"
        "sequence,kind,started_at,protection_management_path,outcome,releases_hold,operator_statement,"
        "finished_at) VALUES ('release','c1','r1','h','o',1,'resolve',?,'unknown','resolved',1,'manual',?)",
        (TIME, TIME),
    )
    assert history.get(query + "&recovery=unresolved").json()["total_count"] == 0
    assert history.get(query + "&recovery=resolved").json()["total_count"] == 1
    assert history.get(CHANGES + "?result=succeeded").json()["total_count"] == 0


def test_empty_validation_and_existing_consumers(history):
    for state in REACHABLE_RUN_STATES:
        assert history.get(RUNS, params={"state": state}).json()["total_count"] == 0
    for path in (RUNS, CHANGES):
        for params in ({"domain": "net%"}, {"risk": "safe"}, {"limit": 101}, {"limit": 0}):
            assert history.get(path, params=params).status_code == 422
        assert history.get(path, headers={"Authorization": "Bearer invalid"}).status_code == 401
    for path in ("/api/v1/runs?state=preview", "/api/v1/changes?result=failed"):
        assert history.get(path).json()["count"] == 0


def test_history_and_existing_lists_share_host_scope(history, database):
    attempt(database, 1)
    database.execute(
        "INSERT INTO hosts (host_id,identity_basis,identity_confidence,first_seen_at,last_seen_at) "
        "VALUES ('other','machine_id','high',?,?)", (TIME, TIME),
    )
    database.execute("UPDATE hosts SET last_seen_at='2025-01-01T10:00:00Z' WHERE host_id='h'")
    for path in (RUNS, CHANGES, "/api/v1/runs", "/api/v1/changes"):
        page = history.get(path).json()
        assert page["host_id"] == "other"
        assert page[path.rsplit("/", 1)[1]] == []
        assert page.get("total_count", page.get("count")) == 0
