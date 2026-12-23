"""Stored attempts only. Unlike a Run detail read, history needs no plan revalidation."""

from datetime import datetime
from typing import Literal

from localplane.backend.api.schemas import Model
from localplane.backend.db.database import Database

Domain = Literal["network", "docker", "systemd"]
Risk = Literal["low", "medium", "high", "medium_or_higher", "unknown"]


class Attempt(Model):
    object_id: str
    object_name: str
    operation: str
    created_at: datetime
    risk_tier: Literal["low", "medium", "high"] | None


class HistoricalRun(Attempt):
    run_id: str
    change_id: str | None
    state: str
    host_effect: str


class HistoricalChange(Attempt):
    change_id: str
    run_id: str | None
    result: str
    mutation_outcome: str | None
    verification_outcome: str
    recovery_state: str


class RunHistory(Model):
    host_id: str
    total_count: int
    runs: list[HistoricalRun]


class ChangeHistory(Model):
    host_id: str
    total_count: int
    changes: list[HistoricalChange]


# A missing or inconsistent counterpart must not drop the primary record. In particular,
# a Change cannot borrow a risk from another plan for the same target or operation.
_LINK = """
    c.run_id = r.run_id AND c.preview_id = r.preview_id AND c.host_id = r.host_id
    AND c.operation = r.operation AND c.object_id = r.object_id
"""
_PREVIEW = """
    LEFT JOIN run_previews p ON p.preview_id = r.preview_id AND p.operation = r.operation
        AND p.risk_tier IN ('low', 'medium', 'high')
        AND EXISTS (
            SELECT 1 FROM observations ob WHERE ob.observation_id = p.observation_id
            AND ob.sweep_id = p.sweep_id AND ob.host_id = r.host_id AND ob.object_id = r.object_id
        )
"""
_RUNS = f"""
    SELECT r.rowid AS sequence, r.created_at, r.operation, r.object_id,
           COALESCE(o.display_name, r.object_id) AS object_name, p.risk_tier,
           r.run_id, r.state, r.host_effect, c.change_id
    FROM runs r
    LEFT JOIN objects o ON o.object_id = r.object_id AND o.host_id = r.host_id
    LEFT JOIN changes c ON {_LINK}
    {_PREVIEW}
    WHERE r.host_id = ?
"""
_CHANGES = f"""
    SELECT c.rowid AS sequence, c.created_at, c.operation, c.object_id,
           COALESCE(o.display_name, c.object_id) AS object_name, p.risk_tier,
           c.change_id, r.run_id, c.result, c.mutation_outcome, c.verification_outcome,
           CASE WHEN c.result <> 'recovery_required' THEN 'not_required'
                WHEN EXISTS (SELECT 1 FROM change_recovery_attempts a
                             WHERE a.change_id = c.change_id AND a.releases_hold = 1)
                THEN 'resolved' ELSE 'unresolved' END AS recovery_state
    FROM changes c
    LEFT JOIN objects o ON o.object_id = c.object_id AND o.host_id = c.host_id
    LEFT JOIN runs r ON {_LINK}
    {_PREVIEW}
    WHERE c.host_id = ?
"""


def _page(
    db: Database, host_id: str, projection: str, domain: Domain | None,
    risk: Risk | None, limit: int, **filters: str | None,
) -> tuple[int, list[dict]]:
    """Only module constants supply SQL and column names. Count and cap the same snapshot."""
    clauses = ["1"]
    params: list[str | int] = [host_id]
    if domain:
        clauses.append("substr(operation, 1, instr(operation, '.') - 1) = ?")
        params.append(domain)
    if risk == "unknown":
        clauses.append("risk_tier IS NULL")
    elif risk == "medium_or_higher":
        clauses.append("risk_tier IN ('medium', 'high')")
    elif risk:
        clauses.append("risk_tier = ?")
        params.append(risk)
    for column, value in filters.items():
        if value is not None:
            clauses.append(f"{column} = ?")
            params.append(value)
    rows = db.query(
        f"SELECT *, COUNT(*) OVER () AS total FROM ({projection}) "
        f"WHERE {' AND '.join(clauses)} ORDER BY created_at DESC, sequence DESC LIMIT ?",
        (*params, limit),
    )
    return (rows[0]["total"] if rows else 0), [
        {k: row[k] for k in row.keys() if k not in ("sequence", "total")} for row in rows
    ]


def runs(
    db: Database, host_id: str, domain: Domain | None, risk: Risk | None,
    state: str | None, limit: int,
) -> RunHistory:
    total, rows = _page(db, host_id, _RUNS, domain, risk, limit, state=state)
    return RunHistory(host_id=host_id, total_count=total, runs=[HistoricalRun(**r) for r in rows])


def changes(
    db: Database, host_id: str, domain: Domain | None, risk: Risk | None,
    result: str | None, recovery: str | None, mutation: str | None,
    verification: str | None, limit: int,
) -> ChangeHistory:
    total, rows = _page(
        db, host_id, _CHANGES, domain, risk, limit, result=result, recovery_state=recovery,
        mutation_outcome=mutation, verification_outcome=verification,
    )
    return ChangeHistory(
        host_id=host_id, total_count=total, changes=[HistoricalChange(**r) for r in rows],
    )
