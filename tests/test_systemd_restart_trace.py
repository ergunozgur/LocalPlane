"""Offline restart diagnostic. From the repository root with test dependencies:

    PYTHONPATH=src python -m tests.test_systemd_restart_trace

For another synthetic graph, call replay(estate({...})) with target.service as
the root. Each trace.rows() item is (parent, relation, reference, kind, load).
`inspect` checks released dependency metadata, not a job or an effect edge.
`unresolved` means no loaded object; `unknown` is not evidence of absence.
The first 256 distinct reasons for admitted work are retained, including later
references to the same work. Graph limits can omit reasons. Check trace.truncated
and the ordinary gaps: this is not a completeness or eligibility decision.
"""

import pytest

from localplane.agent.providers import systemd
from localplane.backend.domain.systemd_lifecycle import (
    SystemdLifecycleContext,
    SystemdServiceAction,
    assess_lifecycle_protection,
)
from tests.test_systemd import FakeSystemdConnection
from tests.test_systemd_effect_jobs import TARGET, estate, graph


LEAF = "missing.service"


def replay(state, **limits):
    """Run the actual traversal with one fresh, in-memory fixture connection."""
    connection = FakeSystemdConnection(state)
    trace = connection._effect_trace = systemd._EffectTrace()
    provider = systemd.SystemdProvider(runtime_path=None, connection_factory=lambda: connection)
    result = provider.observe_effect_graph(TARGET, "restart", **limits)
    if result.status == "failed" or any(gap in result.gaps for gap in (
        "effect_graph.node_limit", "effect_graph.depth_limit", "effect_graph.edge_limit",
        "effect_graph.read_failed",
    )):
        trace.truncated = True
    return result, trace


def example(start=True, inspect=True):
    state = estate({
        TARGET: {"Requires": ["new.service"] if start else [],
                 "Conflicts": ["old.service"] if inspect else []},
        "new.service": {"Requires": [LEAF]},
        "old.service": {"Requires": [LEAF]},
        LEAF: {},
    })
    state.units[LEAF]["LoadState"] = "not-found"
    return state


if __name__ == "__main__":
    result, trace = replay(example())
    print(result.status, result.gaps, f"truncated={trace.truncated}")
    for row in trace.rows():
        print(*row)


@pytest.mark.parametrize("start,inspect", [(True, False), (False, True), (True, True)])
def test_missing_dependency_reasons_and_hold(monkeypatch, start, inspect):
    monkeypatch.setattr(systemd, "_now", lambda: "2026-01-01T00:00:00Z")
    plain, traced = example(start, inspect), example(start, inspect)
    baseline = graph(plain)
    result, trace = replay(traced)
    assert result.as_dict() == baseline.as_dict()
    assert traced.calls == plain.calls
    assert traced.calls.count(("get_unit", LEAF)) == 1
    assert result.gaps == (f"effect_graph.load_state:{LEAF}",)
    assert result.status == "partial" and not result.complete and not trace.truncated
    expected = []
    if start:
        expected.append(("new.service", "Requires", LEAF, "start", "not-found"))
    if inspect:
        expected.append(("old.service", "Requires", LEAF, "inspect", "not-found"))
    assert [row for row in trace.rows() if row[2] == LEAF] == expected
    assert (LEAF in result.units) is start
    assert [edge["source"] for edge in result.edges if edge["target"] == LEAF] == (
        ["new.service"] if start else []
    )
    context = SystemdLifecycleContext(
        status=result.status, observed_at=result.observed_at, target_unit=TARGET,
        action=SystemdServiceAction.RESTART, effect_units=result.units,
        effect_complete=result.complete, gaps=result.gaps,
        management_complete=True, management_units=("route.service",),
        agent_complete=True, agent_unit="agent.service",
    )
    assert assess_lifecycle_protection(context).status == "unknown"


def test_late_parent_and_relation_survive_visited_job_but_duplicates_collapse():
    state = estate({
        TARGET: {"Requires": [LEAF, "later.service"]},
        "later.service": {"Requires": [LEAF, LEAF], "Wants": [LEAF]},
        LEAF: {},
    })
    state.units[LEAF]["LoadState"] = "not-found"
    _, trace = replay(state)
    assert [row for row in trace.rows() if row[2] == LEAF] == [
        (TARGET, "Requires", LEAF, "start", "not-found"),
        (TARGET, "Requires", LEAF, "inspect", "not-found"),
        ("later.service", "Requires", LEAF, "start", "not-found"),
        ("later.service", "Wants", LEAF, "start", "not-found"),
    ]


@pytest.mark.parametrize("failure,outcome", [
    ("absent", "unresolved"), ("read", "unknown"), ("unexpected", "unknown"),
])
def test_no_raw_load_or_fabricated_absence(monkeypatch, failure, outcome):
    monkeypatch.setattr(systemd, "_now", lambda: "2026-01-01T00:00:00Z")
    state = example()
    state.units[LEAF]["LoadState"] = "unexpected provider payload"
    if failure == "absent":
        del state.units[LEAF]
    elif failure == "read":
        state.fail_units.add(LEAF)
    baseline = graph(state)
    result, trace = replay(state)
    assert result.as_dict() == baseline.as_dict()
    assert result.status == "partial" and trace.truncated is (failure == "read")
    assert [row[-1] for row in trace.rows() if row[2] == LEAF] == [outcome, outcome]
    assert "provider payload" not in repr(trace)


@pytest.mark.parametrize("limits", [{"max_nodes": 1}, {"max_depth": 0}, {"max_edges": 1}])
def test_graph_limits_are_visible(limits):
    result, trace = replay(example(), **limits)
    assert trace.truncated and not result.complete
    expected = {"loaded"} if "max_edges" in limits else set()
    assert {row[-1] for row in trace.rows()} == expected


def test_rejected_start_does_not_borrow_a_cached_load():
    state = example(inspect=False)
    state.units[TARGET]["Requisite"] = [LEAF]
    result, trace = replay(state, max_depth=1)
    assert trace.truncated and "effect_graph.depth_limit" in result.gaps
    assert [row for row in trace.rows() if row[2] == LEAF] == [
        (TARGET, "Requisite", LEAF, "verify", "not-found"),
        (TARGET, "Requisite", LEAF, "inspect", "not-found"),
    ]


def test_trace_limit_does_not_limit_the_graph():
    names = [f"child{i}.service" for i in range(17)]
    state = estate({TARGET: {"Requires": names}, **{n: {"Requires": names} for n in names}})
    result, trace = replay(state)
    assert result.complete and len(result.edges) == 18 * 17
    assert trace.truncated and len(list(trace.rows())) == 256
