"""Compare saved evidence in-process, with no live providers."""

import json

import pytest

from localplane.agent.providers.docker import DockerProvider
from localplane.backend.config import Settings
from localplane.backend.domain.identity import identify_container
from localplane.protocol.diagnostic_policy import LoadedDiagnosticPolicy
from tests.conftest import AuthenticatedTestClient, create_authenticated_app, docker_container


URL = "/api/v1/observations/sweeps/compare"
WHEN = "2026-01-01T00:00:00+00:00"


@pytest.fixture
def client(tmp_path, database, monkeypatch):
    monkeypatch.setattr("localplane.backend.app.load_diagnostic_policy",
                        lambda: LoadedDiagnosticPolicy("unsafe", None))
    settings = Settings(database.path, tmp_path / "unused.sock", 1, 60, "WARNING", False)
    with AuthenticatedTestClient(create_authenticated_app(settings, database)) as client:
        for host, seen in (("elsewhere", "2025-01-01T00:00:00+00:00"), ("local", WHEN)):
            client.app.state.context.ingestor.hosts.upsert(
                dict(host_id=host, identity_basis="test", identity_confidence="high"), seen
            )
        yield client


def save(client, *entries, host="local", fidelity="complete", **changes):
    batch = dict(
        capability="docker.containers.observe", provider="docker", provider_version="27",
        status="ok", started_at=WHEN, completed_at=WHEN,
        containers=[
            dict(method="unix_socket_http", fidelity=fidelity, observed_at=WHEN,
                 facts=dict(container_id=key * 64, name=name, image="private-image"))
            for key, name in entries
        ],
    )
    return client.app.state.context.ingestor.ingest_container_sweep(
        {"host_id": host, "containers": batch | changes}
    ).sweep_id


def test_only_historical_ids_in_request_order_and_bounded_per_side(client, database):
    left = save(client, ("a", "web"), ("b", "worker"), ("c", "old"))
    right = save(client, ("d", "web"), ("c", "renamed"))
    save(client)  # Neither operand is latest.
    absent = sorted(identify_container("local", k * 64).object_id for k in "ab")
    other = identify_container("local", "d" * 64).object_id
    before = database.connection.total_changes
    result = client.get(URL, params=dict(left=left, right=right, limit=1))
    assert result.json() == {
        "coverage": "observed_ids_only", "left_sweep_id": left, "right_sweep_id": right,
        "left_only": absent[:1], "right_only": [other], "shared_count": 1,
        "left_only_count": 2, "right_only_count": 1, "truncated": True,
    }
    reverse = client.get(URL, params=dict(left=right, right=left, limit=200)).json()
    assert reverse["left_only"] == [other] and reverse["right_only"] == absent
    assert not reverse["truncated"]
    assert database.connection.total_changes == before


@pytest.mark.parametrize("changes", [
    dict(status="partial"), dict(status="failed"), dict(scope="targeted"),
    dict(issues=[{"message": "private-issue"}]), dict(fidelity="partial"),
    dict(provider="other"), dict(capability="other"), dict(provider_version="28"),
])
def test_incompatible_sweep_is_not_an_empty_set(client, changes):
    left = save(client, ("a", "private-name"), **changes)
    result = client.get(URL, params=dict(left=left, right=save(client)))
    assert result.status_code == 409 and "private" not in result.text


@pytest.mark.parametrize("version", ["unknown", "  "])
def test_matching_missing_versions_do_not_establish_compatibility(client, version):
    pair = dict(left=save(client, provider_version=version), right=save(client, provider_version=version))
    result = client.get(URL, params=pair)
    assert result.status_code == 409 and result.json()["error"]["code"] == "incompatible_inventory"


def test_duplicate_ids_and_wrong_recorded_count_are_refused(client, database):
    empty = save(client)
    # Ingestion now flags duplicate input before the membership check. Model
    # previously stored duplicates separately, keeping both observation rows.
    partial = save(client, ("a", "web"), ("a", "web"))
    result = client.get(URL, params=dict(left=empty, right=partial))
    assert result.status_code == 409
    assert result.json()["error"]["code"] == "incompatible_inventory"
    duplicate = save(client, ("a", "web"), ("b", "worker"))
    database.execute("UPDATE observations SET object_id = ? WHERE sweep_id = ?",
                     (identify_container("local", "a" * 64).object_id, duplicate))
    wrong = save(client)
    database.execute("UPDATE observation_sweeps SET object_count = 1 WHERE sweep_id = ?", (wrong,))
    for bad in (duplicate, wrong):
        result = client.get(URL, params=dict(left=empty, right=bad))
        assert result.status_code == 409
        assert result.json()["error"]["code"] == "invalid_inventory_membership"


def test_collected_gap_is_not_empty_and_a_later_inventory_can_compare(client, database, docker_daemon):
    daemon = docker_daemon(version="27.1.1")
    provider = DockerProvider(daemon.path)
    ingestor = client.app.state.context.ingestor
    key = "a" * 64

    def collect(listed):
        daemon.responses["/containers/json"] = (200, json.dumps(listed))
        batch = provider.observe_containers()
        return ingestor.ingest_container_sweep({"host_id": "local", "containers": batch.as_dict()})

    empty = collect([])
    path = f"/containers/{key}/json"
    daemon.responses[path] = (200, json.dumps(docker_container("b" * 64, "web")))
    gap = collect([{"Id": key}])
    assert gap.status == "partial" and gap.object_count == 0
    daemon.responses[path] = (200, json.dumps(docker_container(key, "web")))
    recovered = collect([{"Id": key}])

    before = list(daemon.requests), database.connection.total_changes
    refused = client.get(URL, params=dict(left=gap.sweep_id, right=recovered.sweep_id))
    assert refused.status_code == 409
    assert refused.json()["error"]["code"] == "incompatible_inventory"
    result = client.get(URL, params=dict(left=empty.sweep_id, right=recovered.sweep_id))
    assert result.status_code == 200
    assert result.json()["right_only"] == [identify_container("local", key).object_id]
    assert result.json()["left_only"] == [] and result.json()["shared_count"] == 0
    assert (daemon.requests, database.connection.total_changes) == before


def test_scope_selection_auth_and_empty_inventory(client):
    left, right = save(client), save(client)
    pair = dict(left=left, right=right)
    zero = client.get(URL, params=pair).json()
    assert zero["coverage"] == "observed_ids_only" and zero["shared_count"] == 0
    for unknown in (save(client, host="elsewhere"), "sweep_" + "0" * 32):
        assert client.get(URL, params=dict(left=left, right=unknown)).status_code == 404
    for invalid in (
        {}, pair | dict(right=left), pair | dict(left=[left, right]), pair | dict(filter="private"),
        pair | dict(left="private"), pair | dict(limit=0), pair | dict(limit=201),
    ):
        result = client.get(URL, params=invalid)
        assert result.status_code == 422 and "private" not in result.text
    del client.headers["authorization"]
    assert client.get(URL, params=pair).status_code == 401
    assert client.get(URL).status_code == 401
