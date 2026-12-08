"""Finds the map location of places that have none, with the free US Census batch geocoder.

    python -m fcc_etl run geocode

Only new and changed addresses are sent. Locations from Medicare or the owner are never replaced.
An address the Census can't place for sure goes to admin_queue (kind 'geocode', key: the place id) and
gets no location: a missing pin is better than a wrong one. About 4% of California homes end up there.

Never Google: its terms don't allow keeping the results or showing them on another map.
"""

import csv
import io
import json
import re
import sqlite3
from collections import deque
from collections.abc import Iterator
from datetime import UTC, datetime

from fcc_etl import workdb
from fcc_etl.http import Fetcher, FetchError
from fcc_etl.jobs import JobContext, JobResult

URL = "https://geocoding.geo.census.gov/geocoder/locations/addressbatch"
BATCH = 1_000
"""The Census takes 10,000, but the answer has to start within the Fetcher's read timeout. 5,000 didn't."""
MIN_BATCH = 50
"""A batch that fails is halved down to this size, then skipped."""
MAX_REQUESTS = 8
"""Per normal batch, over the whole run. Halving every batch down to 250 takes 7."""
MAX_PROBLEMS = 10
"""Problem lines in the result. Any more are only counted."""

DIRECTIONS = {"NORTH": "N", "SOUTH": "S", "EAST": "E", "WEST": "W"}
DIRECTIONS |= {"NORTHEAST": "NE", "NORTHWEST": "NW", "SOUTHEAST": "SE", "SOUTHWEST": "SW"}


def _waiting(db: sqlite3.Connection) -> list[tuple[int, list[str]]]:
    """Places to look up, with the address to send."""
    rows = db.execute(
        "SELECT p.id, p.street, p.city, p.state, p.zip, a.address FROM places p"
        " LEFT JOIN geocode_attempts a ON a.place_id = p.id"
        " WHERE p.street <> '' AND (p.lat IS NULL OR p.lng IS NULL OR p.geocode_source = 'census')"
        " ORDER BY p.id"
    )
    waiting = []
    for place_id, street, city, state, zip_code, tried in rows:
        address = [" ".join((part or "").split()) for part in (street, city, state.upper(), zip_code)]
        address[3] = address[3][:5]
        if json.dumps(address) != tried:
            waiting.append((place_id, address))
    return waiting


def _answers(text: str) -> Iterator[tuple[int, dict | None]]:
    """(place id, match). A match is None for "No_Match", and for a "Tie" between several places."""
    for row in csv.reader(io.StringIO(text)):
        if len(row) >= 6 and row[0].isdecimal() and row[2] == "Match":
            lng, lat = map(float, row[5].split(","))
            yield int(row[0]), {"quality": row[3].lower(), "address": row[4], "lat": lat, "lng": lng}
        elif len(row) >= 3 and row[0].isdecimal() and row[2] in ("No_Match", "Tie"):
            yield int(row[0]), None


def _is_sure(sent: list[str], match: dict) -> bool:
    """A "non_exact" match can be another street, so it must keep our house number and ZIP code.

    715 W Baseline Rd is not 715 E Baseline Rd. A direction that only one side has is fine.
    """
    if match["quality"] == "exact":
        return True
    street = match["address"].partition(",")[0]
    number, found = (re.match(r"\d+", text) for text in (sent[0], street))
    same_number = number and found and number[0] == found[0]
    same_zip = sent[3] and match["address"].endswith(f" {sent[3]}")
    ours, theirs = _directions(sent[0]), _directions(street)
    return bool(same_number and same_zip and (not ours or not theirs or ours == theirs))


def _directions(street: str) -> set[str]:
    words = (DIRECTIONS.get(word, word) for word in re.findall(r"[A-Z]+", street.upper()))
    return {word for word in words if word in DIRECTIONS.values()}


def _save(db: sqlite3.Connection, place_id: int, sent: list[str], match: dict | None, now: str) -> bool:
    sure = match is not None and _is_sure(sent, match)
    db.execute(
        "INSERT OR REPLACE INTO geocode_attempts (place_id, address, result, tried_at) VALUES (?, ?, ?, ?)",
        (place_id, json.dumps(sent), "matched" if sure else "unmatched", now),
    )
    found = (match["lat"], match["lng"], "census", match["quality"]) if sure else (None,) * 4
    # The source is checked again: another job may have located the place while we waited.
    db.execute(
        "UPDATE places SET lat = ?, lng = ?, geocode_source = ?, geocode_quality = ?"
        " WHERE id = ? AND (lat IS NULL OR lng IS NULL OR geocode_source = 'census')",
        (*found, place_id),
    )
    if not sure:
        db.execute(
            "INSERT INTO admin_queue (kind, key, payload, created_at) VALUES ('geocode', ?, ?, ?)"
            " ON CONFLICT (kind, key) DO UPDATE SET payload = excluded.payload, status = 'open',"
            " created_at = excluded.created_at, resolved_at = NULL",
            (str(place_id), json.dumps({"address": sent, "suggestion": match}), now),
        )
    return sure


def _split(rows: list, size: int) -> list[list]:
    return [rows[start : start + size] for start in range(0, len(rows), size)]


def _may_work_smaller(error: Exception) -> bool:
    """Timeouts, dropped connections and 5xx. Not CircuitOpen, or a host that asked for a long pause."""
    if not isinstance(error, FetchError):
        return False
    if error.status is not None:
        return error.status >= 500
    # Without a status, the cause is only in the text. A drop during the TLS handshake is an SSLError.
    dropped = ("ConnectionError", "SSLError", "ChunkedEncodingError")
    return str(error).startswith(("ReadTimeout", "ConnectTimeout", *dropped))


def geocode(db: sqlite3.Connection, fetcher: Fetcher) -> JobResult:
    waiting = _waiting(db)
    now = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    located = queued = 0
    problems = []
    batches = deque(_split(waiting, BATCH))
    requests_left = MAX_REQUESTS * len(batches)
    while batches:
        if not requests_left:
            problems.insert(0, "Stopped, run again to finish: too many batches failed.")
            break
        requests_left -= 1
        rows = batches.popleft()
        batch = dict(rows)
        file = io.StringIO()
        csv.writer(file).writerows([place_id, *address] for place_id, address in batch.items())
        try:
            response = fetcher.request(
                "POST",
                URL,
                files={"addressFile": ("addresses.csv", file.getvalue().encode(), "text/csv")},
                data={"benchmark": "Public_AR_Current"},
                retries=0,  # a smaller batch is the retry
            )
            answers = {id: match for id, match in _answers(response.content.decode()) if id in batch}
        except (FetchError, ValueError, csv.Error) as error:
            if not _may_work_smaller(error):
                problems.insert(0, f"Stopped, run again to finish: {error}")
                break
            if len(rows) > MIN_BATCH:
                batches.extendleft(reversed(_split(rows, max((len(rows) + 1) // 2, MIN_BATCH))))
            else:
                skipped = f"{len(rows)} addresses (place ids {rows[0][0]} to {rows[-1][0]})"
                problems.append(f"Skipped {skipped}. Run again to retry: {error}")
            continue
        with db:
            for place_id, match in answers.items():
                if _save(db, place_id, batch[place_id], match, now):
                    located += 1
                else:
                    queued += 1
        if missing := len(batch) - len(answers):
            problems.append(f"The Census left out {missing} of {len(batch)} addresses. Run again to retry.")
    if len(problems) > MAX_PROBLEMS:
        problems[MAX_PROBLEMS:] = [f"And {len(problems) - MAX_PROBLEMS} more problems."]
    with db:
        # Located since it was queued: by a corrected address, Medicare or the owner. The suggestion
        # goes, so that "approved" can't be read as approving it.
        db.execute(
            "UPDATE admin_queue SET status = 'approved', resolved_at = ?,"
            " payload = json_set(payload, '$.suggestion', NULL) WHERE kind = 'geocode'"
            " AND status = 'open' AND key IN (SELECT CAST(id AS TEXT) FROM places WHERE lat IS NOT NULL)",
            (now,),
        )
    message = f"Located {located} of {len(waiting)} places. {queued} went to the admin queue."
    return JobResult(ok=not problems, message="\n".join([message, *problems]))


def run(ctx: JobContext) -> JobResult:
    db = workdb.connect()
    try:
        return geocode(db, Fetcher())
    finally:
        db.close()
