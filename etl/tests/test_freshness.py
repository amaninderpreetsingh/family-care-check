import sqlite3
import sys
from datetime import UTC, datetime

import pytest

from fcc_etl import alerts, d1, jobs, workdb
from fcc_etl.__main__ import main
from fcc_etl.jobs import JobContext, freshness
from fcc_etl.snapshot import snapshot

NOW = datetime(2026, 12, 7, 18, 30, tzinfo=UTC)
# source, release_label, published_date, fetched_at: each one inside its window on 7 December.
FRESH = [
    ("cdss", None, "2026-12-06", "2026-12-06T13:17:00+00:00"),
    ("cms", "2026-12-02", "2026-11-01", "2026-12-03T14:23:00+00:00"),
    ("cdph", None, None, "2026-12-03T12:41:00+00:00"),
    ("hcai", "2025 selected", "2025-12-31", "2026-09-01T12:00:00+00:00"),
    ("dhcs", "alw", None, "2026-11-10T12:00:00+00:00"),
    ("pbj", "2026-04-01", "2026-10-20", "2026-10-21T12:00:00+00:00"),
]


class Answer:
    def __init__(self, body=None, status=200):
        self.status_code = status
        self.ok = status < 400
        self.headers = {}
        self.json = lambda: body

    def raise_for_status(self):
        pass


class Cloudflare:
    """Stands in for requests.Session: runs the SQL in SQLite, with the real PAGES tables."""

    def __init__(self):
        self.db = sqlite3.connect(":memory:", isolation_level=None)
        self.db.row_factory = sqlite3.Row
        for file in sorted((d1.ROOT / "migrations" / "pages").glob("*.sql")):
            self.db.executescript(file.read_text())
        self.status = 200
        self.purged = []

    def get(self, url, **_):
        return Answer({"version": "abc123"})

    def post(self, url, *, json, **_):
        if self.status != 200:
            return Answer({}, self.status)
        if url.endswith("/purge_cache"):
            self.purged += json["files"]
            return Answer({"success": True})
        rows = [dict(row) for row in self.db.execute(json["sql"], json.get("params", []))]
        return Answer({"success": True, "result": [{"results": rows, "meta": {"size_after": 0}}]})

    def stored(self):
        return {row["source"]: dict(row) for row in self.db.execute("SELECT * FROM source_freshness")}


@pytest.fixture
def work(tmp_path, monkeypatch):
    monkeypatch.setenv("FCC_WORKDB_PATH", str(tmp_path / "work.sqlite"))
    conn = workdb.connect()
    for source, label, published, fetched in FRESH:
        release(conn, source, label, published, fetched)
    for job in ("cdss_reports", "chf_pdfs"):
        job_run(conn, job, "2026-12-06T10:00:00Z")
    yield conn
    conn.close()


@pytest.fixture
def cloudflare(monkeypatch):
    for name in ("CLOUDFLARE_ACCOUNT_ID", "FCC_D1_PAGES_ID", "CF_ETL_TOKEN", "CF_ZONE_ID"):
        monkeypatch.setenv(name, "x")
    return Cloudflare()


@pytest.fixture
def sent(monkeypatch):
    """Emails and notifications that would have gone out."""
    out = {"emails": [], "notifications": [], "email_status": 200}
    monkeypatch.setenv("RESEND_API_KEY", "test-key")
    monkeypatch.setenv("FCC_ALERT_EMAIL", "owner@example.com")

    def post(url, *, json, **_):
        assert url == "https://api.resend.com/emails"
        out["emails"].append(json)
        return Answer(status=out["email_status"])

    def run(command, **_):
        assert command[0] == "/usr/bin/osascript"
        out["notifications"].append(command)

    monkeypatch.setattr(alerts.requests, "post", post)
    monkeypatch.setattr(alerts.subprocess, "run", run)
    return out


def stored_key(source, day):
    """Where snapshot() keeps a file: under the day we first got it."""
    return f"raw/{source}/{day.replace('-', '/')}/abc.csv"


def release(conn, source, label, published, fetched, status="loaded"):
    with conn:
        conn.execute(
            "INSERT INTO source_releases"
            " (source, release_label, published_date, url, sha256, bytes, fetched_at, r2_key, status)"
            " VALUES (?, ?, ?, 'x', hex(randomblob(8)), 1, ?, ?, ?)",
            (source, label, published, fetched, stored_key(source, fetched[:10]), status),
        )


def job_run(conn, job, at, status="ok"):
    with conn:
        conn.execute(
            "INSERT INTO job_runs (job, started_at, finished_at, status) VALUES (?, ?, ?, ?)",
            (job, at, at, status),
        )


def check(cloudflare):
    return freshness.run(JobContext("freshness"), session=cloudflare, now=NOW)


def test_on_time_sources_are_written_and_nobody_is_alerted(work, cloudflare, sent):
    result = check(cloudflare)
    assert result.ok, result.message
    stored = cloudflare.stored()
    assert {source: row["expected_days"] for source, row in stored.items()} == {
        "cdss": 14,
        "cdss_reports": 7,
        "cms": 45,
        "cdph": 21,
        "chf": 30,
        "hcai": 730,  # a year, plus up to a year for HCAI to publish
        "dhcs": 45,
        "pbj": 120,
    }
    assert {row["status"] for row in stored.values()} == {"ok"}
    assert stored["cms"]["as_of"] == "2026-11-01"
    assert stored["cms"]["last_success_at"] == "2026-12-03T14:23:00Z"
    assert stored["cms"]["last_checked_at"] == "2026-12-07T18:30:00Z"
    assert cloudflare.purged == ["https://familycarecheck.com/data-we-use?fcc-version=abc123"]
    assert sent["emails"] == sent["notifications"] == []


def test_a_missed_window_is_written_emailed_and_notified(work, cloudflare, sent):
    with work:
        work.execute(
            "UPDATE source_releases SET r2_key = ? WHERE source = 'cdph'", (stored_key("cdph", "2026-11-15"),)
        )
        work.execute("UPDATE source_releases SET release_label = '2026-10-22' WHERE source = 'cms'")
        work.execute("DELETE FROM job_runs WHERE job = 'chf_pdfs'")
    # None of these count: a refused file, an old Medicare archive loaded today, a failed run.
    release(work, "cdph", None, None, "2026-12-07T12:00:00+00:00", "failed")
    release(work, "cms", "2023-08-30", "2023-08-01", "2026-12-07T12:00:00+00:00")
    job_run(work, "chf_pdfs", "2026-12-07T10:00:00Z", "failed")

    assert check(cloudflare).ok
    late = {source for source, row in cloudflare.stored().items() if row["status"] == "late"}
    assert late == {"cdph", "chf", "cms"}
    notes = {source: row["note"] for source, row in cloudflare.stored().items()}
    assert notes["cdph"] == "No new data since 2026-11-15."
    assert notes["cms"] == "No new data since 2026-10-22."
    [email], [notification] = sent["emails"], sent["notifications"]
    assert email["to"] == ["owner@example.com"]
    for name in ("enforcement file", "Cal Health Find", "Medicare (CMS):"):
        assert name in email["text"] and name in notification[-1]
    assert "assisted living" not in email["text"]


def test_a_state_file_that_stopped_changing_is_late_however_often_we_fetch_it(work, cloudflare, sent):
    class R2:
        def put_object(self, **_):
            pass

    with work:
        work.execute("DELETE FROM source_releases WHERE source IN ('cdss', 'cdph')")
    for source in ("cdss", "cdph"):
        for day in (10, 27):
            at = datetime(2026, 11, day, 13, tzinfo=UTC)
            snapshot(work, R2(), source, b"same", "csv", url="x", fetched_at=at)
        snapshot(work, R2(), source, b"same", "csv", url="x", fetched_at=NOW)
    with work:
        work.execute("UPDATE source_releases SET status = 'loaded'")
    check(cloudflare)
    stored = cloudflare.stored()
    for source in ("cdss", "cdph"):
        assert (stored[source]["status"], stored[source]["note"]) == ("late", "No new data since 2026-11-10.")
        assert stored[source]["last_success_at"] == "2026-12-07T18:30:00Z"


def test_a_limited_run_is_not_a_full_success(work, tmp_path, cloudflare, sent, monkeypatch):
    with work:
        work.execute("DELETE FROM job_runs")
    (tmp_path / "chf_pdfs.py").write_text(
        "from fcc_etl.jobs import JobResult\n\ndef run(ctx):\n    return JobResult()\n"
    )
    monkeypatch.setattr(jobs, "__path__", [str(tmp_path)])
    monkeypatch.delitem(sys.modules, "fcc_etl.jobs.chf_pdfs", raising=False)

    def status():
        chf = next(s for s in freshness.SOURCES if s.id == "chf")
        return freshness.check(work, chf, datetime.now(UTC))["status"]

    for args in (["--limit", "5"], ["--limit=5"]):
        assert main(["run", "chf_pdfs", *args]) == 0
        assert status() == "late"
    assert main(["run", "chf_pdfs"]) == 0
    assert status() == "ok"


def test_the_alert_goes_out_even_if_the_site_cannot_be_updated(work, cloudflare, sent):
    cloudflare.status = 403
    assert not check(cloudflare).ok
    assert "HTTP 403" in sent["emails"][0]["text"] and len(sent["notifications"]) == 1


def test_an_unreadable_source_is_alerted_and_does_not_stop_the_others(work, cloudflare, sent, monkeypatch):
    with work:
        work.execute("UPDATE source_releases SET release_label = 'soon' WHERE source = 'cms'")
    assert not check(cloudflare).ok
    assert "Medicare (CMS)" in sent["emails"][0]["text"]
    assert len(cloudflare.stored()) == 7 and "cms" not in cloudflare.stored()

    monkeypatch.setenv("FCC_WORKDB_PATH", "/dev/null/work.sqlite")
    assert not check(cloudflare).ok
    assert len(sent["emails"]) == len(sent["notifications"]) == 2


def test_an_email_that_cannot_be_sent_still_notifies_and_fails_the_job(work, cloudflare, sent, monkeypatch):
    with work:
        work.execute("DELETE FROM source_releases WHERE source = 'dhcs'")
    sent["email_status"] = 422
    refused = check(cloudflare)
    monkeypatch.delenv("FCC_ALERT_EMAIL")
    unset = check(cloudflare)
    assert not refused.ok and "HTTP 422" in refused.message
    assert not unset.ok and "FCC_ALERT_EMAIL" in unset.message
    assert len(sent["notifications"]) == 2


def test_the_cli_records_a_heartbeat_for_every_job(work, tmp_path, monkeypatch):
    bodies = {"hb_good": "return JobResult()", "hb_bad": "return JobResult(ok=False)", "hb_crash": "1 / 0"}
    for name, body in bodies.items():
        code = f"from fcc_etl.jobs import JobResult\n\ndef run(ctx):\n    {body}\n"
        (tmp_path / f"{name}.py").write_text(code)
    monkeypatch.setattr(jobs, "__path__", [str(tmp_path)])
    assert main(["run", "hb_good"]) == 0
    assert main(["run", "hb_bad"]) == 1
    with pytest.raises(ZeroDivisionError):
        main(["run", "hb_crash"])
    rows = work.execute("SELECT job, status FROM job_runs WHERE job LIKE 'hb_%'")
    assert dict(map(tuple, rows)) == {"hb_good": "ok", "hb_bad": "failed", "hb_crash": "failed"}

    # A heartbeat that can't be written never hides how the job went.
    monkeypatch.setenv("FCC_WORKDB_PATH", "/dev/null/work.sqlite")
    assert main(["run", "hb_good"]) == 0
    with pytest.raises(ZeroDivisionError):
        main(["run", "hb_crash"])
