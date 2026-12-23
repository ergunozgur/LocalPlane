"""Bind an explicit read to one Docker inventory generation without sending paths."""

import hashlib
import json


def _digest(value: list | dict) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def selection_digest(facts: dict, index: int | None) -> str:
    # Check the generation independently so a restart is never reported as a
    # mount change simply because the combined selection no longer matches.
    generation = _digest([facts["container_id"], facts["pid"], facts["started_at"], facts["restart_count"]])
    return generation if index is None else generation + ":" + _digest(facts["mounts"][index])
