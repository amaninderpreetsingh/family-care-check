import sqlite3
from datetime import date
from pathlib import Path

from fcc_etl import workdb
from fcc_etl.jobs import build_rcfe, cdss_rcfe

CDSS = Path(__file__).parent / "fixtures" / "cdss"
NOW = "2026-12-07T13:00:00Z"


def test_other_jobs_can_write_during_the_nearby_search(tmp_path, monkeypatch):
    path = tmp_path / "work.sqlite"
    db = workdb.connect(path)
    with db:
        db.execute(
            "INSERT INTO source_releases (id, source, url, sha256, bytes, fetched_at, r2_key, status,"
            " published_date) VALUES (1, 'cdss', '', '', 0, ?, '', 'loaded', '2026-12-06')",
            (NOW,),
        )
    cdss_rcfe.load(db, 1, (CDSS / "rcfe.csv").read_text(), NOW, accept_count=True)
    with db:
        for license in ("990000001", "990000002"):
            cdss_rcfe._save_detail(db, license, (CDSS / "detail_415600980.json").read_text(), 1)
            db.execute(
                "INSERT INTO cdss_report_lists (license, seen, published_reports, read_at)"
                " VALUES (?, '', 0, ?)",
                (license, NOW),
            )

    other_job = sqlite3.connect(path, timeout=0)  # fails at once if the database is locked
    searches = []

    def nearest(card, candidates):
        with other_job:
            other_job.execute("UPDATE source_releases SET bytes = bytes + 1")
        searches.append(card["slug"])
        return []

    monkeypatch.setattr(build_rcfe, "nearest", nearest)
    result = build_rcfe.build_rcfe(db, date(2026, 12, 7))

    assert len(searches) == 2  # the lock would start with the first page saved
    assert "Built 2 assisted living pages, 2 of them new" in result.message
    assert other_job.execute("SELECT count(*) FROM page_outputs").fetchone() == (2,)
    other_job.close()
    db.close()
