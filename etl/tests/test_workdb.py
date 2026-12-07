import sqlite3

import pytest

from fcc_etl import workdb


def schema(conn):
    return [tuple(row) for row in conn.execute("SELECT name, sql FROM sqlite_master ORDER BY type, name")]


def test_running_migrations_twice_changes_nothing(tmp_path):
    path = tmp_path / "work" / "fcc.sqlite"
    first = workdb.connect(path)
    before = schema(first)
    with first:
        first.execute("INSERT INTO page_outputs (kind, key, json, hash) VALUES ('facility', 'a', '{}', 'h1')")
    first.close()

    second = workdb.connect(path)
    assert schema(second) == before
    assert second.execute("SELECT key FROM page_outputs").fetchone()["key"] == "a"
    assert {name for name, _ in before} >= {
        *("source_releases", "job_runs", "facilities", "facility_ids", "places", "license_succession"),
        *("facility_coverage", "source_documents", "summaries", "summary_items", "summary_quotes"),
        *("page_outputs", "admin_queue"),
    }


def test_a_broken_file_rolls_back_whole_and_a_changed_one_is_refused(tmp_path):
    files = tmp_path / "schema"
    files.mkdir()
    (files / "000_a.sql").write_text("CREATE TABLE a (x);")
    (files / "010_b.sql").write_text("CREATE TABLE b (x); CREATE TABLE a (x);")
    db = tmp_path / "fcc.sqlite"
    with pytest.raises(sqlite3.OperationalError, match="already exists"):
        workdb.connect(db, files)

    (files / "010_b.sql").write_text("CREATE TABLE b (x);")
    conn = workdb.connect(db, files)  # would fail if half of the broken file had been kept
    assert {"a", "b"} <= {name for name, _ in schema(conn)}

    (files / "000_a.sql").write_text("CREATE TABLE a (x, y);")
    with pytest.raises(RuntimeError, match="000_a.sql changed"):
        workdb.connect(db, files)
