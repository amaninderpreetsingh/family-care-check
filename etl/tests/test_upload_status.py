import sqlite3
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

from fcc_etl import d1, workdb
from fcc_etl.jobs import upload_status

NOW = datetime(2026, 12, 8, 11, 0, tzinfo=UTC)


class Cloudflare:
    """Stands in for requests.Session: runs the SQL in SQLite, with the real APP tables."""

    def __init__(self):
        self.db = sqlite3.connect(":memory:", isolation_level=None)
        self.db.row_factory = sqlite3.Row
        for file in sorted((d1.ROOT / "migrations" / "app").glob("*.sql")):
            self.db.executescript(file.read_text())

    def post(self, url, *, json, **_):
        rows = [dict(row) for row in self.db.execute(json["sql"], json["params"])]
        body = {"success": True, "result": [{"results": rows}]}
        return SimpleNamespace(status_code=200, json=lambda: body)


@pytest.fixture
def site(tmp_path):
    work, app = workdb.connect(tmp_path / "fcc.sqlite"), Cloudflare()

    def upload(source, sha256, at="2026-12-07T10:00:05.700Z"):
        app.db.execute(
            "INSERT INTO uploads (source, r2_key, filename, sha256, size_bytes, uploaded_at)"
            " VALUES (?, ?, 'f', ?, 1, ?)",
            [source, f"uploads/{source}/2026-12-07/{sha256}.csv", sha256, at],
        )

    def release(source, sha256, status, at="2026-12-07T10:00:05+00:00"):
        with work:
            work.execute(
                "INSERT INTO source_releases (source, url, sha256, bytes, fetched_at, r2_key, status)"
                " VALUES (?, 'u', ?, 1, ?, 'k', ?)",
                (source, sha256, at, status),
            )

    def ran(job, message, at="2026-12-07T12:00:00Z"):
        with work:
            work.execute(
                "INSERT INTO job_runs (job, started_at, finished_at, status, message)"
                " VALUES (?, ?, ?, 'failed', ?)",
                (job, at, at, message),
            )

    def results():
        db = d1.D1("fcc-app-test", database_id="1234", account_id="a", token="t", session=app)
        upload_status.update(work, db, NOW)
        return {
            row["sha256"]: (row["status"], row["error"], row["processed_at"])
            for row in app.db.execute("SELECT * FROM uploads")
        }

    yield SimpleNamespace(upload=upload, release=release, ran=ran, results=results)
    work.close()


DONE = "2026-12-08T11:00:00.000Z"


def test_each_file_gets_its_result(site):
    for source, sha256, status in [
        ("hcai", "a", "loaded"),
        ("hcai", "b", "superseded"),
        ("dhcs", "c", "failed"),
        ("cdph_listing", "d", "failed"),
    ]:
        site.upload(source, sha256)
        site.release(source, sha256, status)
    site.ran(
        "dhcs_alw",
        "uploads/dhcs/2026-12-07/x.csv not loaded, kept the last good data: ValueError: another file\n"
        "uploads/dhcs/2026-12-07/c.csv not loaded, kept the last good data: ValueError: no City column\n"
        "Late.",
    )
    site.ran("crosswalk", "CDPH listing refused, kept the last good one: last week", "2026-12-01T12:00:00Z")
    site.ran("crosswalk", "CDPH listing refused, kept the last good one: facid 12 is listed twice")
    assert site.results() == {
        "a": ("processed", None, DONE),
        "b": ("processed", None, DONE),
        "c": ("failed", "ValueError: no City column", DONE),
        "d": ("failed", "facid 12 is listed twice", DONE),
    }


def test_a_file_the_mac_has_not_used_since_its_upload_keeps_waiting(site):
    site.upload("cdph_listing", "unused")
    site.upload("dhcs", "again")
    site.release("dhcs", "again", "failed", at="2026-12-06T10:00:05+00:00")
    site.upload("hcai", "half")
    site.release("hcai", "half", "fetched")
    assert set(site.results().values()) == {("uploaded", None, None)}
