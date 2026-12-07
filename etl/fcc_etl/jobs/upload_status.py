"""Tells /admin/uploads what became of each file: loaded, or refused and why.

    FCC_ENV=production python -m fcc_etl run upload_status      # after hcai, dhcs_alw and crosswalk

Writes only the result columns of `uploads` in APP. A file no job has used yet stays 'uploaded'.
"""

import sqlite3
from contextlib import closing
from datetime import UTC, datetime

from fcc_etl import config, d1, workdb
from fcc_etl.jobs import JobContext, JobResult

JOBS = {"hcai": "hcai", "dhcs": "dhcs_alw", "cdph_listing": "crosswalk"}


def update(work: sqlite3.Connection, db: d1.D1, now: datetime) -> JobResult:
    counts = {"processed": 0, "failed": 0}
    waiting = db.select(
        "SELECT id, source, r2_key, sha256, uploaded_at FROM uploads WHERE status = 'uploaded'"
    )
    for upload in waiting:
        # Not a result from before the file was uploaded again. The times differ after the seconds.
        release = work.execute(
            "SELECT status, fetched_at FROM source_releases WHERE source = ? AND sha256 = ?"
            " AND status != 'fetched' AND substr(fetched_at, 1, 19) >= ?",
            (upload["source"], upload["sha256"], upload["uploaded_at"][:19]),
        ).fetchone()
        if not release:
            continue
        failed = release["status"] == "failed"
        status = "failed" if failed else "processed"
        db.execute(
            "UPDATE uploads SET status = ?, error = ?, processed_at = ?"
            " WHERE id = ? AND status = 'uploaded' AND uploaded_at = ?",
            [
                status,
                _reason(work, upload, release["fetched_at"]) if failed else None,
                now.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.000Z"),
                upload["id"],
                upload["uploaded_at"],
            ],
        )
        counts[status] += 1
    return JobResult(message=f"Uploads: {counts['processed']} loaded, {counts['failed']} refused.")


def _reason(work: sqlite3.Connection, upload: dict, since: str) -> str:
    """From the message of the run that refused the file: the only place that has it."""
    listing = upload["source"] == "cdph_listing"
    refused = "CDPH listing refused" if listing else f"{upload['r2_key']} not loaded"
    run = work.execute(
        "SELECT message FROM job_runs WHERE job = ? AND substr(finished_at, 1, 19) >= ?"
        " AND instr(message, ?) ORDER BY id LIMIT 1",
        (JOBS[upload["source"]], since[:19], refused),
    ).fetchone()
    if not run:
        return "The Mac couldn’t load it."
    line = run["message"].partition(refused)[2].splitlines()[0]
    return line.partition(": ")[2][:500]


def run(ctx: JobContext) -> JobResult:
    # First, because it refuses to go on unless this is a production run.
    db = d1.D1(
        "APP",
        database_id=config.require("FCC_D1_APP_ID"),
        account_id=config.require("CLOUDFLARE_ACCOUNT_ID"),
        token=config.require("CF_ETL_TOKEN"),
    )
    with closing(workdb.connect()) as work:
        return update(work, db, datetime.now(UTC))
