"""The state's list of assisted living (RCFE) licenses, their detail pages, and owner changes.

    python -m fcc_etl run cdss_rcfe [--max-details N] [--accept-row-count]

Daily at 05:17. The state rebuilds the file about weekly. If it looks wrong, nothing is loaded and the
last good data stays. A changed license gets its FacilityDetail read again, and every open one about
weekly, up to N a run at 1 a second. So the first load of details takes about a week of runs.

Names and addresses are stored as the state writes them, often in capitals.
"""

import argparse
import hashlib
import json
import re
import sqlite3
import unicodedata
from datetime import UTC, datetime, timedelta

from fcc_etl import workdb
from fcc_etl.http import CircuitOpen, Fetcher, FetchError
from fcc_etl.jobs import JobContext, JobResult
from fcc_etl.snapshot import r2_client, snapshot
from fcc_etl.succession import link, normalize_address

API = "https://www.ccld.dss.ca.gov/transparencyapi/api"  # without "www." it answers 400
FILE_URL = f"{API}/DownloadStateData?id=ResidentialElderCareFacility"

MAX_ROW_CHANGE = 0.05
FIRST_LOAD_ROWS = 13_364
"""Rows on 2026-12-07. The first load has no earlier one to compare with."""
MAX_DETAILS = 2000
DETAIL_MAX_AGE = timedelta(days=7)

STATUSES = {"LICENSED": "open", "ON PROBATION": "probation", "PENDING": "pending", "CLOSED": "closed"}
DATES = ("License First Date", "Closed Date", "Last Visit Date")
COUNTS = (
    *("Inspection Visits", "Complaint Visits", "Other Visits", "Total Visits"),
    *("Inspect TypeA", "Inspect TypeB", "Other TypeA", "Other TypeB", "Complaint Type A", "Complaint Type B"),
    *("Total Allegations", "Inconclusive Allegations", "Substantiated Allegations"),
    *("Unsubstantiated Allegations", "Unfounded Allegations"),
)
REQUIRED = {
    *("Facility Type", "Facility Number", "Facility Name", "Licensee", "Facility Telephone Number"),
    *("Facility Address", "Facility City", "Facility Zip", "County Name", "Facility Capacity"),
    *("Facility Status", "Citation Numbers"),
    *("All Visit Dates", "Inspection Visit Dates", "Other Visit Dates"),
    *DATES,
    *COUNTS,
}
COMPLAINT = ("date", "substantiated", "inconclusive", "unsubstantiated", "unfounded", "type_a", "type_b")


class BadFile(ValueError):
    """The file is not what we expect, so none of it is loaded."""


def parse(text: str) -> tuple[dict[str, dict], list[str]]:
    """Rows by license number, and the license numbers of rows we can't read."""
    # Not the csv module: the state doesn't escape quotes inside a field, and csv then shifts the
    # columns after it. Every field is quoted, so '","' is the real separator.
    lines = [line.strip()[1:-1].split('","') for line in text.split("\n") if line.strip()]
    header = lines[0] if lines else []
    if missing := REQUIRED - set(header):
        raise BadFile(f"columns are missing: {', '.join(sorted(missing))}")
    if not header[-1].startswith("Complaint Info"):
        raise BadFile("the last column is not the complaint list")

    rows, unreadable = {}, []
    fixed = len(header) - 1  # the last heading covers 7 cells per complaint
    for cells in lines[1:]:
        row = dict(zip(header[:fixed], (cell.strip() for cell in cells), strict=False))
        license = row.get("Facility Number", "")
        if license in rows:
            raise BadFile(f"license {license} is listed twice")
        try:
            if len(cells) <= fixed or not re.fullmatch(r"\d{9}", license) or not row["Facility Name"]:
                raise ValueError
            if row["Facility Status"] not in STATUSES:
                raise ValueError
            for name in DATES:
                _date(row[name])
            for name in COUNTS:
                int(row[name])
            int(row["Facility Capacity"] or 0)
        except ValueError:
            unreadable.append(license or "(no number)")
            continue
        rows[license] = row | {"complaints": _complaints(cells[fixed:])}
    return rows, unreadable


def _complaints(cells: list[str]) -> list[dict] | None:
    """None if the list is broken: one license has a cell missing, so we can't tell which is which."""
    if cells == ["No Complaints"]:
        return []
    try:
        return [
            dict(zip(COMPLAINT, [_date(cells[i]), *map(int, cells[i + 1 : i + 7])], strict=True))
            for i in range(0, len(cells), len(COMPLAINT))
        ]
    except ValueError:
        return None


def _date(text: str) -> str | None:
    """'9/2/2026' -> '2026-09-02'"""
    return datetime.strptime(text, "%m/%d/%Y").date().isoformat() if text else None


def load(db: sqlite3.Connection, release_id: int, text: str, now: str, accept_count: bool) -> list[str]:
    """Stores new and changed rows. Returns the licenses it could not read; their last good data stays."""
    rows, unreadable = parse(text)
    stored = {row["license"]: row for row in db.execute("SELECT * FROM cdss_rcfe")}
    before = sum(row["removed_from_source_at"] is None for row in stored.values()) or FIRST_LOAD_ROWS
    if not accept_count and abs(len(rows) - before) > MAX_ROW_CHANGE * before:
        raise BadFile(f"it has {len(rows)} readable rows, and we expected about {before}")

    with db:
        db.execute("BEGIN IMMEDIATE")
        slugs = {row["slug"] for row in db.execute("SELECT slug FROM facilities")}
        order = list(STATUSES)  # an open home gets the plain web address before a closed one does
        for license, row in sorted(rows.items(), key=lambda r: (order.index(r[1]["Facility Status"]), r[0])):
            data = json.dumps(row, ensure_ascii=False)
            if license in stored and stored[license]["data"] == data:
                continue
            db.execute(
                "INSERT INTO cdss_rcfe (license, data, first_seen_release_id, last_seen_release_id)"
                " VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET data = excluded.data, detail_due = 1",
                (license, data, release_id, release_id),
            )
            db.execute(
                "INSERT INTO cdss_rcfe_history (license, release_id, seen_at, data) VALUES (?, ?, ?, ?)",
                (license, release_id, now, data),
            )
            _save_facility(db, license, row, slugs, now)
        db.executemany(
            "UPDATE cdss_rcfe SET last_seen_release_id = ?, removed_from_source_at = NULL WHERE license = ?",
            [(release_id, license) for license in rows],
        )
        db.executemany(
            "UPDATE cdss_rcfe SET removed_from_source_at = coalesce(removed_from_source_at, ?)"
            " WHERE license = ?",
            [(now, license) for license in stored.keys() - rows.keys() - set(unreadable)],
        )
    return unreadable


def _save_facility(db: sqlite3.Connection, license: str, row: dict, slugs: set[str], now: str) -> None:
    status = STATUSES[row["Facility Status"]]
    # Trust the status over the dates: the state leaves old closing dates on open homes.
    closed_on = _date(row["Closed Date"]) if status == "closed" else None
    opened_on = None if _is_application(row) else _date(row["License First Date"])
    known = db.execute(
        "SELECT facility_id FROM facility_ids WHERE id_type = 'cdss_license' AND id_value = ?", (license,)
    ).fetchone()
    if not known and status == "closed" and not opened_on:
        return  # an application that never became a license

    facts = {
        "place_id": _place_id(db, row),
        "name": row["Facility Name"],
        "status": status,
        "opened_on": opened_on,
        "closed_on": closed_on,
        "capacity": int(row["Facility Capacity"]) if row["Facility Capacity"] else None,
        "phone": row["Facility Telephone Number"] or None,
        "data_changed_at": now,
    }
    if known:
        facility_id = known["facility_id"]
        columns = ", ".join(f"{name} = :{name}" for name in facts)
        db.execute(f"UPDATE facilities SET {columns} WHERE id = :id", facts | {"id": facility_id})
    else:
        # Not random: reviews point at this id, so a rebuilt work database must give the same one.
        facility_id = f"fcc-{hashlib.sha256(f'cdss_license:{license}'.encode()).hexdigest()[:16]}"
        slug = _slug(f"{row['Facility Name']} {row['Facility City']} ca")
        if slug in slugs:
            slug = f"{slug}-license-{license}"
        slugs.add(slug)
        facts |= {"id": facility_id, "kind": "rcfe", "scope": "ca_full", "state": "ca", "slug": slug}
        db.execute(
            f"INSERT INTO facilities ({', '.join(facts)}) VALUES ({', '.join(f':{name}' for name in facts)})",
            facts,
        )
    db.execute(
        "INSERT INTO facility_ids (id_type, id_value, facility_id, valid_from, valid_to, source)"
        " VALUES ('cdss_license', ?, ?, ?, ?, 'cdss') ON CONFLICT (id_type, id_value, facility_id)"
        " DO UPDATE SET valid_from = excluded.valid_from, valid_to = excluded.valid_to",
        (license, facility_id, opened_on, closed_on),
    )


def _is_application(row: dict) -> bool:
    """Not a license yet, or never. The state puts a first date on many applications: for one it denied
    or that was withdrawn, the day that happened. Those can have visits too."""
    if row["Facility Status"] != "CLOSED":
        return row["Facility Status"] == "PENDING"
    if row["Closed Date"]:
        return row["License First Date"] in ("", row["Closed Date"])
    return not row["Last Visit Date"]


def _place_id(db: sqlite3.Connection, row: dict) -> int | None:
    street, city, zip_code = row["Facility Address"], row["Facility City"], row["Facility Zip"]
    if not street or not zip_code:
        return None  # some applications have no address yet
    address = normalize_address(street, zip_code)
    if place := db.execute("SELECT id FROM places WHERE address_norm = ?", (address,)).fetchone():
        return place["id"]
    return db.execute(
        "INSERT INTO places (address_norm, street, city, state, zip, county) VALUES (?, ?, ?, 'ca', ?, ?)",
        (address, street, city, zip_code, row["County Name"].title() or None),
    ).lastrowid


def _slug(text: str) -> str:
    plain = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", "-", plain.replace("'", "").replace("&", " and ")).strip("-")


def fetch_details(db: sqlite3.Connection, r2, fetcher: Fetcher, limit: int) -> tuple[int, list[str]]:
    """Returns how many it read, and what went wrong. A license that fails is tried again next run."""
    due = db.execute(
        "SELECT c.license FROM cdss_rcfe c"
        " JOIN facility_ids i ON i.id_type = 'cdss_license' AND i.id_value = c.license"
        " JOIN facilities f ON f.id = i.facility_id"
        " WHERE c.removed_from_source_at IS NULL"
        " AND (c.detail_due OR (f.status <> 'closed' AND c.detail_checked_at < ?))"
        # Changed ones first, then never read (open before closed), then the weekly re-check. Ones that
        # failed last time go last, so they can't stop every run at the same place.
        " ORDER BY c.detail_due = 2, c.detail_due DESC, c.detail IS NULL,"
        " f.status = 'closed', c.detail_checked_at, c.license"
        " LIMIT ?",
        (_utc(datetime.now(UTC) - DETAIL_MAX_AGE), limit),
    ).fetchall()
    failed = "UPDATE cdss_rcfe SET detail_due = 2 WHERE license = ?"
    done, problems = 0, []
    for (license,) in due:
        url = f"{API}/FacilityDetail/{license}"
        try:
            response = fetcher.get(url)
        except FetchError as error:
            with db:
                db.execute(failed, (license,))
            problems.append(f"Detail {license}: {error}")
            if isinstance(error, CircuitOpen):
                break
            continue
        release = snapshot(db, r2, "cdss_detail", response.content, "json", url=url, headers=response.headers)
        try:
            detail = json.loads(response.content)
            # An unknown license still answers 200, with "Facility Number Not Found".
            good = detail["FacilityDetail"]["FACILITYNUMBER"] == license
        except (ValueError, KeyError, TypeError):
            good = False
        with db:
            _set_status(db, release.id, "loaded" if good else "failed")
            if good:
                _save_detail(db, license, json.dumps(detail, ensure_ascii=False), release.id)
            else:
                db.execute(failed, (license,))
        if good:
            done += 1
        else:
            problems.append(f"Detail {license}: not the page we asked for")
    return done, problems


def _save_detail(db: sqlite3.Connection, license: str, text: str, release_id: int) -> None:
    now = _utc(datetime.now(UTC))
    old = db.execute("SELECT detail FROM cdss_rcfe WHERE license = ?", (license,)).fetchone()
    if old["detail"] != text:
        db.execute(
            "UPDATE facilities SET data_changed_at = ? WHERE id ="
            " (SELECT facility_id FROM facility_ids WHERE id_type = 'cdss_license' AND id_value = ?)",
            (now, license),
        )
    db.execute(
        "UPDATE cdss_rcfe SET detail = ?, detail_release_id = ?, detail_checked_at = ?, detail_due = 0"
        " WHERE license = ?",
        (text, release_id, now, license),
    )


def _set_status(db: sqlite3.Connection, release_id: int, status: str) -> None:
    db.execute("UPDATE source_releases SET status = ? WHERE id = ?", (status, release_id))


def _utc(when: datetime) -> str:
    return when.strftime("%Y-%m-%dT%H:%M:%SZ")


def update(
    db: sqlite3.Connection,
    r2,
    fetcher: Fetcher,
    *,
    accept_count: bool = False,
    max_details: int = MAX_DETAILS,
) -> JobResult:
    try:
        response = fetcher.get(FILE_URL)
    except FetchError as error:
        return JobResult(ok=False, message=f"Could not get the state's file: {error}")
    release = snapshot(db, r2, "cdss", response.content, "csv", url=FILE_URL, headers=response.headers)
    now = _utc(datetime.now(UTC))
    try:
        unreadable = load(db, release.id, response.content.decode("utf-8-sig", "replace"), now, accept_count)
    except BadFile as error:
        with db:
            _set_status(db, release.id, "failed")
        return JobResult(ok=False, message=f"Kept the last good data. The state's file was refused: {error}")
    # The file's own date is in its name: ResidentialElderCareFacility12062026.csv
    named = re.search(r"(\d\d)(\d\d)(\d{4})\.csv", response.headers.get("Content-Disposition", ""))
    published = f"{named[3]}-{named[1]}-{named[2]}" if named else None
    with db:
        _set_status(db, release.id, "loaded")
        db.execute("UPDATE source_releases SET published_date = ? WHERE id = ?", (published, release.id))

    done, problems = fetch_details(db, r2, fetcher, max_details)
    with db:
        db.execute("BEGIN IMMEDIATE")
        link(db, now)
    if unreadable:
        some = ", ".join(unreadable[:20])
        problems.insert(0, f"Kept old data for {len(unreadable)} unreadable rows: {some}")
    message = f"Loaded the state's file dated {published}. Read {done} detail pages."
    return JobResult(ok=not problems, message="\n".join([message, *problems]))


def run(ctx: JobContext) -> JobResult:
    parser = argparse.ArgumentParser(prog="cdss_rcfe")
    parser.add_argument("--max-details", type=int, default=MAX_DETAILS)
    parser.add_argument(
        "--accept-row-count", action="store_true", help="load a file whose row count moved more than 5%%"
    )
    options = parser.parse_args(ctx.args)
    db = workdb.connect()
    try:
        return update(
            db,
            r2_client(),
            Fetcher(),
            accept_count=options.accept_row_count,
            max_details=options.max_details,
        )
    finally:
        db.close()
