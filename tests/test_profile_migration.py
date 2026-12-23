"""Exercise the profile rebuild against populated, disposable 0016 stores."""
from contextlib import closing
import shutil
import sqlite3

import pytest

from localplane.backend.db.database import (
    MIGRATIONS_DIR, MigrationError, apply_migrations, open_database,
)
from tests.test_operation_history import attempt
from tests.test_runs import _seed_a_published_plan


def _records(db):
    return {
        table: [dict(row) for row in db.query(f"SELECT * FROM {table} ORDER BY 1")]
        for table in ("run_previews", "runs", "run_confirmations", "changes", "object_write_locks")
    }


def _schema(db):
    return {(r["type"], r["name"]): r["sql"] for r in db.query(
        "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL"
    )}


def test_profile_rebuild_preserves_authenticated_history_and_constraints(tmp_path):
    staged = tmp_path / "migrations"
    staged.mkdir()
    for source in MIGRATIONS_DIR.glob("*.sql"):
        if int(source.name[:4]) <= 16:
            shutil.copy(source, staged)

    with closing(open_database(tmp_path / "upgrade.db", staged)) as db:
        with db.transaction():
            _seed_a_published_plan(db)
            attempt(db, "service")
            attempt(db, "container", operation="docker.container.restart")
            db.execute("INSERT INTO object_write_locks VALUES ('l','h','o','mtu','run_legacy','t')")
        records, schema = _records(db), _schema(db)
        history = db.query("SELECT * FROM schema_migrations ORDER BY version")
        assert [row["version"] for row in history] == list(range(1, 17))
        assert not db.query("PRAGMA foreign_key_check")

        # Fault only the disposable copy, after all three rebuilds and trigger
        # recreation. The check must catch the dangling Change before commit.
        migration = "0017_profile_transaction.sql"
        shutil.copy(MIGRATIONS_DIR / migration, staged)
        with (staged / migration).open("a") as script:
            script.write("\nDELETE FROM runs WHERE run_id = 'rservice';\n")
        with pytest.raises(MigrationError, match="0017_profile_transaction.*foreign-key violation"):
            apply_migrations(db, staged)
        assert not db.connection.in_transaction
        assert db.query_one("PRAGMA foreign_keys")[0] == 1
        assert db.query("SELECT * FROM schema_migrations ORDER BY version") == history
        assert _schema(db) == schema and _records(db) == records
        assert not db.query("PRAGMA foreign_key_check")

        # Isolate the profile rebuild from the later operator-choice trigger changes.
        shutil.copy(MIGRATIONS_DIR / migration, staged)
        assert [m.version for m in apply_migrations(db, staged)] == [17]
        assert db.query("SELECT * FROM schema_migrations WHERE version <= 16 ORDER BY version") == history
        for preview in records["run_previews"]:
            preview["profile_plan"] = None
        assert _records(db) == records
        rebuilt = _schema(db)
        for key, definition in schema.items():
            if key[0] in ("index", "trigger"):
                assert rebuilt[key] == definition
        assert db.query_one("PRAGMA foreign_keys")[0] == 1
        assert not db.query("PRAGMA foreign_key_check")
        assert db.query_one("PRAGMA integrity_check")[0] == "ok"

        with closing(open_database(tmp_path / "fresh.db", staged)) as fresh:
            versions = "SELECT version, name, checksum FROM schema_migrations ORDER BY version"
            assert [r["version"] for r in fresh.query(versions)] == list(range(1, 18))
            assert db.query(versions) == fresh.query(versions)
            assert _schema(db) == _schema(fresh)

        # Both parents exist, but this confirmation names another Run's preview.
        with pytest.raises(sqlite3.IntegrityError, match="its own run published"):
            db.execute(
                "INSERT INTO run_confirmations (confirmation_id,run_id,purpose,preview_id,"
                "preview_digest,digest_version,required_method,method,policy,source,satisfied_at) "
                "VALUES ('wrong','run_legacy','apply','pservice','sha256:service',1,"
                "'acknowledge','acknowledge','p','authenticated_request','t')"
            )
        with pytest.raises(sqlite3.IntegrityError, match="single-use"):
            db.execute("UPDATE run_confirmations SET consumed_at=NULL WHERE confirmation_id='gservice'")
        with pytest.raises(sqlite3.IntegrityError, match="immutable"):
            db.execute("UPDATE changes SET run_id='run_legacy' WHERE change_id='ccontainer'")
        with pytest.raises(sqlite3.IntegrityError, match="FOREIGN KEY"):
            db.execute("DELETE FROM runs WHERE run_id='rservice'")
        assert _records(db) == records
