"""Builds the page of every assisted living license into `page_outputs`, closed ones included.

    python -m fcc_etl run build_rcfe      # after verify_summaries, before build_index

Applications get no page. A license gets one once its reports have been read, and a home with a new owner
once both licenses' have: without them it would look better than it is. A closed license also waits for its
detail, as only that tells some denied applications apart, and a published page is never deleted. A page that
can't be built stays as it was.
"""

import gzip
import hashlib
import json
import sqlite3
from collections import Counter
from datetime import UTC, date, datetime

from fcc_etl import workdb
from fcc_etl.build import rcfe
from fcc_etl.build.nearby import Candidate, nearest
from fcc_etl.jobs import JobContext, JobResult, freshness
from fcc_etl.jobs.cdss_reports import _seen
from fcc_etl.succession import normalize_address

SOURCES = {source.id: source for source in freshness.SOURCES}
DATES = {"as_of", "agency_date", "fetched_at"}
REFRESH_DAYS = 21
"""The state's file gets a new date every week. Writing 12,000 pages for that alone would use up the Free
plan's daily writes, so a page with no other news waits 3 to 5 weeks. The site warns after 14 weeks."""

LICENSES = """
SELECT c.license, c.data, c.detail, c.removed_from_source_at AS removed, f.id, f.slug, f.status, f.opened_on,
  f.closed_on, f.capacity, f.data_changed_at, p.lat, p.lng,
  r.published_date, r.fetched_at, l.seen, l.published_reports, l.read_at,
  (SELECT county FROM zcta_county WHERE zip = substr(c.data ->> '$."Facility Zip"', 1, 5)
    ORDER BY land DESC, county LIMIT 1) AS zip_county,
  (SELECT id_value FROM facility_ids WHERE facility_id = f.id AND id_type = 'google_place_id'
    ORDER BY source = 'owner' DESC, confidence DESC, id_value LIMIT 1) AS google_place_id
FROM cdss_rcfe c
JOIN facility_ids i ON i.id_type = 'cdss_license' AND i.id_value = c.license
JOIN facilities f ON f.id = i.facility_id
JOIN source_releases r ON r.id = c.last_seen_release_id
LEFT JOIN places p ON p.id = f.place_id
LEFT JOIN cdss_report_lists l ON l.license = c.license
WHERE f.status <> 'pending' AND (f.status <> 'closed' OR f.opened_on IS NOT NULL)
  AND coalesce(c.detail ->> '$.FacilityDetail.STATUS', '') NOT LIKE 'Application%'
  -- One that left the file before we read its detail: we'll never know, so nothing waits for it.
  AND (f.status <> 'closed' OR c.detail IS NOT NULL OR c.removed_from_source_at IS NULL)
ORDER BY c.license
"""


def build_rcfe(db: sqlite3.Connection, today: date) -> JobResult:
    rows = {row["id"]: row for row in db.execute(LICENSES)}
    ready = {id for id, row in rows.items() if _is_read(row)}
    before, after = _owner_changes(db, rows)
    # An open home waits for its previous license. A closed license doesn't wait for the new one.
    built = {id for id in ready if rows[id]["status"] == "closed" or before.get(id, (id,))[0] in ready}
    waiver = _waiver_homes(db, rows)

    packed, candidates, problems = {}, [], []
    for id in sorted(built, key=lambda id: rows[id]["slug"]):
        row = rows[id]
        if row["status"] == "closed":  # the newest one with a page
            links = [link for link in after.get(id, []) if link[0] in built]
            other, changed_on = links[-1] if links else (None, None)
        else:
            other, changed_on = before.get(id, (None, None))
        try:
            previous_or_next = other and _license(db, rows[other], {})
            page = rcfe.build_page(_license(db, row, waiver), previous_or_next, changed_on, today)
        except ValueError as error:
            problems.append(f"Kept the last page of {row['slug']}: {error}")
            continue
        packed[page["slug"]] = gzip.compress(_dump(page).encode(), 1)  # too big to hold them all as they are
        if page["status"] != "closed":
            candidates.append(Candidate(page["card"], page["score"]["source_ids"], page["identity"]["as_of"]))

    # The nearby search takes about a minute. Done before the transaction, so other jobs can write meanwhile.
    changed = {}
    for slug, text in packed.items():
        page = json.loads(gzip.decompress(text))
        if page["status"] != "closed" or not page["owner_change"]:  # else the new license is the one to see
            page["nearby"] = nearest(page["card"], candidates)
        if _is_news(db, page, today):
            changed[slug] = gzip.compress(_dump(page).encode(), 1)
    with db:
        for slug, text in changed.items():
            _save(db, slug, gzip.decompress(text))

    message = f"Built {len(packed)} assisted living pages, {len(changed)} of them new or changed."
    if waiting := len(rows) - len(built):
        message += f" {waiting} wait until their state records are read."
    if gone := [row["slug"] for row in rows.values() if row["removed"] and row["status"] != "closed"]:
        problems.append(f"Open homes the state's file no longer lists: {', '.join(gone[:20])}")
    return JobResult(ok=not problems, message="\n".join([message, *problems[:50]]))


def _is_read(row: sqlite3.Row) -> bool:
    if row["status"] == "closed" and not row["detail"]:
        return False
    # No visits means no reports. A license that left the file can't be read any more.
    return bool(row["read_at"] or row["removed"] or not json.loads(row["data"])["All Visit Dates"])


def _owner_changes(db: sqlite3.Connection, rows: dict) -> tuple[dict, dict]:
    """The newest license before each one, and all those after it, oldest first. With the day it changed."""
    before, after = {}, {}
    for old, new, changed_on in db.execute(
        "SELECT old_facility_id, new_facility_id, coalesce(s.changed_on, f.opened_on) AS day"
        " FROM license_succession s JOIN facilities f ON f.id = new_facility_id"
        " WHERE confirmed_by IS NOT NULL AND day IS NOT NULL ORDER BY day, confidence, 1, 2"
    ):
        if old in rows and new in rows:
            before[new] = old, changed_on
            after.setdefault(old, []).append((new, changed_on))
    return before, after


def _waiver_homes(db: sqlite3.Connection, rows: dict) -> dict[str, dict]:
    """The DHCS source of each license on the Assisted Living Waiver list. The list has no license numbers,
    so it is matched by address, and only where there is a single open license."""
    homes = db.execute(
        "SELECT h.street, h.zip, r.published_date, r.fetched_at FROM dhcs_alw_homes h"
        " JOIN source_releases r ON r.id = h.release_id"
    )
    listed = {normalize_address(home["street"], home["zip"]): home for home in homes}
    addresses = {}
    for row in rows.values():
        if row["status"] != "closed":
            data = json.loads(row["data"])
            addresses[row["license"]] = normalize_address(data["Facility Address"], data["Facility Zip"])
    licenses = Counter(addresses.values())
    return {
        license: _source("dhcs", listed[address]["published_date"], listed[address]["fetched_at"])
        for license, address in addresses.items()
        if address in listed and licenses[address] == 1
    }


def _license(db: sqlite3.Connection, row: sqlite3.Row, waiver: dict[str, dict]) -> rcfe.License:
    """Raises ValueError if the state's row has no full address."""
    data = json.loads(row["data"])
    county = data["County Name"].title() or row["zip_county"]
    if not (county and data["Facility Address"] and data["Facility City"] and data["Facility Zip"]):
        raise ValueError("the state gives no full address")
    file = _source("cdss", row["published_date"], row["fetched_at"])
    # The file shows when there is a new report, so a list that still matches it is as fresh as the file.
    if row["read_at"] and row["seen"] != _seen(data):
        reports = _source("cdss_reports", None, row["read_at"])
    else:
        reports = _source("cdss_reports", None, row["fetched_at"]) | {"as_of": file["as_of"]}
    sources = {"cdss": file, "cdss_reports": reports}
    if row["removed"] and row["status"] == "closed":
        sources = {id: source | {"expected_days": None} for id, source in sources.items()}  # final, not late
    if row["license"] in waiver:
        sources["dhcs"] = waiver[row["license"]]
    reports_read = bool(row["read_at"] or not data["All Visit Dates"])
    return rcfe.License(
        license=row["license"],
        facility_id=row["id"],
        slug=row["slug"],
        status=row["status"],
        opened_on=row["opened_on"],
        closed_on=row["closed_on"],
        capacity=row["capacity"],
        county=county,
        lat=row["lat"],
        lng=row["lng"],
        google_place_id=row["google_place_id"],
        alw=True if row["license"] in waiver else None,
        data_changed_at=row["data_changed_at"],
        data=data,
        detail=json.loads(row["detail"]) if row["detail"] else None,
        removed=bool(row["removed"]),
        reports_read=reports_read,
        published_reports=(row["published_reports"] or 0) if reports_read else None,
        reports=_reports(db, row),
        sources=sources,
    )


def _reports(db: sqlite3.Connection, row: sqlite3.Row) -> list[rcfe.Report]:
    found = []
    for report in db.execute(
        "SELECT c.report_key, c.removed_from_source_at, d.id, d.report_date, d.sentences, d.text_sha256"
        " FROM cdss_reports c JOIN source_documents d ON d.id = c.document_id WHERE c.license = ?"
        " ORDER BY c.report_key",
        (row["license"],),
    ):
        items: dict[int, rcfe.AiItem] = {}
        for id, plain, sentence_id, text in db.execute(
            "SELECT i.id, i.plain_text, q.sentence_id, q.quote_text FROM summaries s"
            " JOIN summary_items i ON i.summary_id = s.id JOIN summary_quotes q ON q.summary_item_id = i.id"
            " WHERE s.document_id = ? AND s.text_sha256 = ? AND s.status = 'passed'"
            " AND i.\"check\" = 'passed' AND i.allegation IS NULL ORDER BY i.ordinal, q.rowid",
            (report["id"], report["text_sha256"]),
        ):
            quote = {"text": text, "sentence_id": sentence_id}
            items.setdefault(id, rcfe.AiItem(plain, [])).quotes.append(quote)
        found.append(
            rcfe.read_report(
                report["report_key"],
                row["license"],
                report["report_date"],
                json.loads(report["sentences"]),
                items.values(),
                listed=not report["removed_from_source_at"],
            )
        )
    return found


def _source(id: str, published: str | None, fetched_at: str) -> dict:
    source = SOURCES[id]
    fetched = datetime.fromisoformat(fetched_at)
    return {
        "id": id,
        "name": source.name,
        "url": source.url,
        "as_of": published or fetched.astimezone(freshness.CALIFORNIA).date().isoformat(),
        "agency_date": published,
        "fetched_at": fetched.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "expected_days": source.expected_days,
    }


def _is_news(db: sqlite3.Connection, page: dict, today: date) -> bool:
    text = _dump(page)
    stored = db.execute(
        "SELECT json FROM page_outputs WHERE kind = 'facility' AND key = ?", (page["slug"],)
    ).fetchone()
    if stored:
        old = json.loads(stored["json"])
        age = (today - date.fromisoformat(old["identity"]["as_of"])).days
        # Spread over 2 weeks, so they don't all come due on one day.
        wait = REFRESH_DAYS + int(hashlib.sha256(page["slug"].encode()).hexdigest(), 16) % 14
        if stored["json"] == text or (age < wait and _undated(old) == _undated(page)):
            return False
    return True


def _save(db: sqlite3.Connection, slug: str, text: bytes) -> None:
    db.execute(
        "INSERT INTO page_outputs (kind, key, json, hash) VALUES ('facility', ?, ?, ?)"
        " ON CONFLICT (kind, key) DO UPDATE SET json = excluded.json, hash = excluded.hash",
        (slug, text.decode(), hashlib.sha256(text).hexdigest()),
    )


def _undated(value: object) -> object:
    """Without the dates that change every time we ask the state."""
    if isinstance(value, dict):
        return {key: _undated(child) for key, child in value.items() if key not in DATES}
    return [_undated(child) for child in value] if isinstance(value, list) else value


def _dump(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def run(ctx: JobContext) -> JobResult:
    db = workdb.connect()
    try:
        return build_rcfe(db, datetime.now(freshness.CALIFORNIA).date())
    finally:
        db.close()
