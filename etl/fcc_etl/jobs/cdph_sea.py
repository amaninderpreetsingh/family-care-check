"""Loads CDPH's state enforcement actions (fines and citations) into `cdph_penalties`.

    python -m fcc_etl run cdph_sea      # Monday and Thursday at 04:41

Any surprise in the file fails the whole load, and the last good data stays as it was.
"""

import csv
import hashlib
import io
import json
import re
import sqlite3
from datetime import UTC, datetime

from fcc_etl import snapshot, workdb
from fcc_etl.http import Fetcher, FetchError
from fcc_etl.jobs import JobContext, JobResult
from fcc_etl.robots import BlockedURL

SOURCE = "cdph"
URL = "https://datavisualization.cdph.ca.gov/t/LNC/views/SEA_CHF/Details.csv"

MIN_SHARE = 0.8
"""Of the last file's rows. Fewer is a broken export: even a whole year ageing out is only about 13%."""


def _text(value: str) -> str | None:
    return value.strip() or None


def _date(value: str) -> str | None:
    value = value.strip()
    return datetime.strptime(value, "%m/%d/%Y").date().isoformat() if value else None


def _dollars(value: str) -> int | None:
    """'$2,050' is 2050, and '($500)' is -500."""
    value = value.strip()
    if not value:
        return None
    if not re.fullmatch(r"\$\d[\d,]*|\(\$\d[\d,]*\)", value):
        raise ValueError(f"not a dollar amount: {value!r}")
    amount = int(re.sub(r"\D", "", value))
    return -amount if value.startswith("(") else amount


# The file's columns in order: its header, our column (None: not kept) and how to read it.
LAYOUT = [
    ("Facility Name", None, _text),  # repeated below
    ("Penalty Number", "penalty_number", _text),
    ("Class Assessed Final", "class_final", _text),
    ("Total Records Found", None, _text),
    ("Appeal Received Date", "appeal_received_date", _date),
    ("Associated Intake ID(s)", "intake_ids", _text),
    ("Associated Violations", "violations", _text),
    ("Citation Date", "citation_date", _date),
    ("Class Assessed Initial", "class_initial", _text),
    ("County", "county", _text),
    ("Disposition", "disposition", _text),
    ("DO Responsible", "district_office", _text),
    ("Facility ID", "cdph_facid", _text),
    ("Facility Name", "facility_name", _text),
    ("Facility Name When Issued", "facility_name_when_issued", _text),
    ("Facility Type", "facility_type", _text),
    ("Penalty Category", "category", _text),
    ("Penalty Issue Date", "issue_date", _date),
    ("Penalty Number", None, _text),
    ("Penalty Type", "penalty_type", _text),
    ("Penalty Type Code", "penalty_type_code", _text),
    ("Survey ID", "survey_id", _text),
    ("URL pt 1", "url_pt1", _text),
    ("URL pt 2", "url_pt2", _text),
    ("URL pt 3", "url_pt3", _text),
    ("Violation From Date", "violation_from", _date),
    ("Violation To Date", "violation_to", _date),
    ("Max. Penalty Issue Date", None, _text),
    ("Total Amount Due Final", "amount_final", _dollars),
    ("Total Amount Due Initial", "amount_initial", _dollars),
    ("Total Balance Due", "balance", _dollars),
]
REQUIRED = ("penalty_number", "cdph_facid", "facility_name", "facility_type", "penalty_type", "issue_date")


def parse(content: bytes) -> list[dict]:
    """Raises ValueError if anything in the file is not as expected."""
    try:
        header, *lines = csv.reader(io.StringIO(content.decode("utf-8-sig"), newline=""), strict=True)
    except csv.Error as error:
        raise ValueError(f"not a readable CSV: {error}") from None
    if [name.strip() for name in header] != [name for name, _, _ in LAYOUT]:
        raise ValueError("the column layout changed")
    rows = {}
    for number, line in enumerate(lines, 1):
        try:
            cells = zip(LAYOUT, line, strict=True)
            row = {column: read(cell) for (_, column, read), cell in cells if column}
        except ValueError as error:
            raise ValueError(f"record {number}: {error}") from None
        if missing := [column for column in REQUIRED if not row[column]]:
            raise ValueError(f"record {number}: no {', '.join(missing)}")
        if row["penalty_number"] in rows:
            raise ValueError(f"record {number}: penalty {row['penalty_number']} is listed twice")
        rows[row["penalty_number"]] = row
    return list(rows.values())


def load(db: sqlite3.Connection, release_id: int, content: bytes, today: str) -> str:
    """Safe to repeat. Returns what changed, or raises ValueError and changes nothing."""
    rows = parse(content)
    with db:
        db.execute("BEGIN IMMEDIATE")
        current = {
            row["penalty_number"]: row
            for row in db.execute(
                "SELECT id, penalty_number, row_hash, removed_from_source_at FROM cdph_penalties"
                " WHERE replaced_on IS NULL"
            )
        }
        listed = sum(row["removed_from_source_at"] is None for row in current.values())
        if not rows or len(rows) < listed * MIN_SHARE:
            raise ValueError(f"only {len(rows)} rows, and the last file had {listed}")

        new = changed = 0
        for row in rows:
            row_hash = hashlib.sha256(json.dumps(row, sort_keys=True).encode()).hexdigest()
            old = current.get(row["penalty_number"])
            if old and old["row_hash"] == row_hash:
                db.execute(
                    "UPDATE cdph_penalties SET last_seen_release_id = ?, removed_from_source_at = NULL"
                    " WHERE id = ?",
                    (release_id, old["id"]),
                )
                continue
            if old:
                db.execute("UPDATE cdph_penalties SET replaced_on = ? WHERE id = ?", (today, old["id"]))
                changed += 1
            else:
                new += 1
            row |= {
                "row_hash": row_hash,
                "first_seen_on": today,
                "first_seen_release_id": release_id,
                "last_seen_release_id": release_id,
            }
            db.execute(
                f"INSERT INTO cdph_penalties ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})",
                list(row.values()),
            )
        gone = db.execute(
            "UPDATE cdph_penalties SET removed_from_source_at = ?"
            " WHERE replaced_on IS NULL AND removed_from_source_at IS NULL AND last_seen_release_id <> ?",
            (today, release_id),
        ).rowcount
        db.execute(
            "UPDATE source_releases SET status = 'superseded' WHERE source = ? AND status = 'loaded'",
            (SOURCE,),
        )
        db.execute("UPDATE source_releases SET status = 'loaded' WHERE id = ?", (release_id,))
    return f"{len(rows)} penalties: {new} new, {changed} changed, {gone} no longer listed."


def run(ctx: JobContext, fetcher: Fetcher | None = None, r2=None) -> JobResult:
    """`fetcher` and `r2` are for test fakes."""
    try:
        response = (fetcher or Fetcher()).get(URL)
    except (FetchError, BlockedURL) as error:
        return JobResult(ok=False, message=f"CDPH penalties not fetched: {error}")
    db = workdb.connect()
    try:
        release = snapshot.snapshot(
            db, r2 or snapshot.r2_client(), SOURCE, response.content, "csv", url=URL, headers=response.headers
        )
        try:
            # Even if we have seen this file before: it may not be the one we loaded last.
            message = load(db, release.id, response.content, datetime.now(UTC).date().isoformat())
        except ValueError as error:
            with db:
                db.execute(
                    "UPDATE source_releases SET status = 'failed' WHERE id = ? AND status <> 'loaded'",
                    (release.id,),
                )
            return JobResult(ok=False, message=f"CDPH penalties not loaded, kept the last good data: {error}")
        return JobResult(message=message)
    finally:
        db.close()
