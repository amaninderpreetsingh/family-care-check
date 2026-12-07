"""Checks that every source is on time, updates `source_freshness` in PAGES, and alerts the owner if not.

    FCC_ENV=production python -m fcc_etl run freshness      # daily at 10:30

Alerts again every day until the source is back on time.
"""

import json
import sqlite3
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import requests

from fcc_etl import alerts, d1, workdb
from fcc_etl.jobs import JobContext, JobResult, dhcs_alw, hcai, publish

CALIFORNIA = ZoneInfo("America/Los_Angeles")

# Days a state file's content may stay the same before it counts as late.
CDSS_DAYS = 14  # rebuilt about weekly (cdss_rcfe.py:5)
CDPH_DAYS = 21  # about weekly, but irregular

CHANGED = "replace(substr(r2_key, length('raw/' || source || '/') + 1, 10), '/', '-')"
"""The day we first got this content: snapshot() files it under raw/<source>/YYYY/MM/DD/. Fetching the same
bytes again moves fetched_at, so that can't tell us a file has stopped changing."""


@dataclass(frozen=True)
class Source:
    id: str
    name: str
    url: str
    expected_days: int
    job: str
    since: str | None = "fetched_at"
    """The `source_releases` column (or SQL) the window is counted from. None: the job's last full success,
    for jobs that read many small documents."""
    upload: bool = False


SOURCES = [
    Source(
        "cdss",
        "California (CDSS) statewide assisted living file",
        "https://www.ccld.dss.ca.gov/transparencyapi/api/DownloadStateData?id=ResidentialElderCareFacility",
        CDSS_DAYS,
        "cdss_rcfe",
        since=CHANGED,
    ),
    Source(
        "cdss_reports",
        "California (CDSS) published reports",
        "https://www.ccld.dss.ca.gov/carefacilitysearch/",
        7,
        "cdss_reports",
        since=None,
    ),
    # By release day, which is cms's label: loading an old archive today must not look like fresh data.
    Source(
        "cms",
        "Medicare (CMS)",
        "https://data.cms.gov/provider-data/topics/nursing-homes",
        45,
        "cms_current",
        since="release_label",
    ),
    Source(
        "cdph",
        "California (CDPH) enforcement file",
        "https://datavisualization.cdph.ca.gov/t/LNC/views/SEA_CHF/Details.csv",
        CDPH_DAYS,
        "cdph_sea",
        since=CHANGED,
    ),
    Source(
        "chf",
        "California (CDPH) inspection reports on Cal Health Find",
        "https://www.cdph.ca.gov/Programs/CHCQ/LCP/CalHealthFind/Pages/Home.aspx",
        30,
        "chf_pdfs",
        since=None,
    ),
    Source(
        "hcai",
        "State money report (HCAI)",
        "https://hcai.ca.gov/data/cost-transparency/",
        hcai.EXPECTED_DAYS,
        "hcai",
        since="published_date",
        upload=True,
    ),
    Source(
        "dhcs",
        "California (DHCS) Assisted Living Waiver list",
        "https://www.dhcs.ca.gov/services/long-term-care-alternatives-home-and-community-based-service-options/assisted-living-waiver/",
        dhcs_alw.EXPECTED_DAYS,
        "dhcs_alw",
        upload=True,
    ),
    Source(
        "pbj",
        "Medicare (CMS) payroll staffing",
        "https://data.cms.gov/quality-of-care/payroll-based-journal-daily-nurse-staffing",
        120,
        "pbj",
        since="published_date",
    ),
]


def check(work: sqlite3.Connection, source: Source, now: datetime) -> dict:
    """The source's `source_freshness` row."""
    if source.since:
        # A refused file is 'failed', so it doesn't count.
        last = work.execute(
            f"SELECT {source.since} AS since, fetched_at AS success, published_date FROM source_releases"
            f" WHERE source = ? AND status IN ('loaded', 'superseded') AND {source.since} IS NOT NULL"
            " ORDER BY since DESC, id DESC LIMIT 1",
            (source.id,),
        ).fetchone()
    else:
        last = work.execute(
            "SELECT finished_at AS since, finished_at AS success, NULL AS published_date FROM job_runs"
            " WHERE job = ? AND status = 'ok'"
            # A --limit run is a trial, not a full success.
            " AND NOT EXISTS (SELECT 1 FROM json_each(stats, '$.args') WHERE value LIKE '--limit%')"
            " ORDER BY finished_at DESC LIMIT 1",
            (source.job,),
        ).fetchone()
    run = work.execute(
        "SELECT status FROM job_runs WHERE job = ? ORDER BY started_at DESC, id DESC LIMIT 1", (source.job,)
    ).fetchone()

    success = last and _time(last["success"])
    as_of = last and (last["published_date"] or _day(last["success"]))
    status, note = "ok", None
    if not last or now - _time(last["since"]) > timedelta(days=source.expected_days):
        status = "late"
        note = f"No new data since {_day(last['since'])}." if last else "No data yet."
    elif run and run["status"] == "failed":
        status, note = "failed", "The last update had a problem."
    return {
        "source": source.id,
        "name": source.name,
        "url": source.url,
        "expected_days": source.expected_days,
        "as_of": as_of,
        "last_success_at": success and _utc(success),
        "last_checked_at": _utc(now),
        "status": status,
        "note": note,
    }


def _time(value: str) -> datetime:
    """A date counts from the start of its day, UTC."""
    time = datetime.fromisoformat(value)
    return time if time.tzinfo else time.replace(tzinfo=UTC)


def _day(value: str) -> str:
    """A time's day in California. A date stays as it is."""
    time = datetime.fromisoformat(value)
    return (time.astimezone(CALIFORNIA) if time.tzinfo else time).date().isoformat()


def _utc(time: datetime) -> str:
    return time.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _store(rows: list[dict], session: requests.Session | None) -> None:
    kind = publish.KINDS["freshness"]
    # row() checks each one against the contract.
    ready = [kind.row(row["source"], json.dumps(row), "") for row in rows]
    db, _, purge = publish.live(session)
    db.upsert_changed(kind.table, [row for row, _ in ready], kind.key, kind.hash_col)
    purge(list(dict.fromkeys(path for _, paths in ready for path in paths)))


def run(ctx: JobContext, session: requests.Session | None = None, now: datetime | None = None) -> JobResult:
    """`session` (for Cloudflare) and `now` are for tests."""
    # First, so a run on a developer's machine never alerts anyone.
    d1.guard_production(session=session)
    now = now or datetime.now(UTC)
    rows, late, problems = [], [], []
    # Whatever breaks, the alert must still go out.
    try:
        work = workdb.connect()
        try:
            for source in SOURCES:
                try:
                    row = check(work, source, now)
                except Exception as error:
                    problems.append(f"{source.name}: not checked: {error}")
                    continue
                rows.append(row)
                if row["status"] == "late":
                    todo = "Add a new file in /admin/uploads." if source.upload else f"Job: {source.job}."
                    late.append(f"{source.name}: {row['note']} {todo}")
        finally:
            work.close()
        if rows:
            _store(rows, session)
    except Exception as error:
        problems.append(f"The site's data dates were not updated: {error}")

    if late or problems:
        title = f"Family Care Check: {len(late)} late sources" if late else "Family Care Check: check failed"
        problems += alerts.send(title, "\n".join([*late, *problems]))
    summary = f"{len(late)} of {len(SOURCES)} sources late."
    return JobResult(ok=not problems, message="\n".join([summary, *late, *problems]))
