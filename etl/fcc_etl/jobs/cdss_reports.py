"""The inspection and complaint reports the state publishes for assisted living (RCFE) licenses.

    python -m fcc_etl run cdss_reports [--max-minutes N]

Daily, after cdss_rcfe. Reads every report of a license whose visit dates or citation counts changed,
at most 1 a second. Each finished license is a checkpoint: a run stops after N minutes, and the next one
goes on from there. N is 2 hours, or 10 while many licenses wait: the first load takes about 80 hours.
"""

import argparse
import fcntl
import hashlib
import json
import re
import sqlite3
import time
from datetime import UTC, datetime
from html.parser import HTMLParser

from fcc_etl import workdb
from fcc_etl.config import WORK_DIR
from fcc_etl.http import CircuitOpen, Fetcher, FetchError
from fcc_etl.jobs import JobContext, JobResult
from fcc_etl.sentences import number_sentences
from fcc_etl.snapshot import r2_client, snapshot

URL = "https://www.ccld.dss.ca.gov/transparencyapi/api/FacilityReports?facNum={license}&inx={index}"
MAX_MINUTES = 120
CATCH_UP_MINUTES = 600
CATCH_UP_OVER = 500
"""Licenses waiting. 2 hours are enough for about 300."""
LOCK = WORK_DIR / "cdss_reports.lock"
MAX_BAD_PAGES = 3
"""Per license. One broken report must not hide the ones after it."""
MAX_BAD_LICENSES = 5
"""In a row. Then the site is broken or doesn't want us, so the run stops."""

TYPE_A = ("Inspect TypeA", "Other TypeA", "Complaint Type A")
TYPE_B = ("Inspect TypeB", "Other TypeB", "Complaint Type B")
WATCHED = ("All Visit Dates", *TYPE_A, *TYPE_B)


ITEM = "\0"
"""Marks the edges of a list item while we read a cell."""


class _Text(HTMLParser):
    """The report's text: one paragraph, heading, list item or "LABEL: value" per line."""

    BREAKS = dict.fromkeys(("br", "p", "div", "table", "tr", "td"), "\n")
    BREAKS |= dict.fromkeys(("li", "ul", "ol"), f"\n{ITEM}\n")

    def __init__(self):
        super().__init__()
        self.open: list[list[str]] = [[]]  # the page, then each cell we are inside
        self.tables: list[list[list[str]]] = []
        self.skip = False
        self.in_allegations = False

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "title"):
            self.skip = True
        self.open[-1].append(self.BREAKS.get(tag, ""))
        if tag == "table":
            self.tables.append([])
        elif tag == "tr":
            self.tables[-1].append([])
        elif tag == "td":
            self.open.append([])

    def handle_endtag(self, tag):
        if tag in ("script", "title"):
            self.skip = False
        if tag == "td":
            # Allegations are one per line, however they start.
            cell = _clean("".join(self.open.pop()), unwrap=not self.in_allegations)
            self.tables[-1][-1].append("" if _is_line_numbers(cell) else cell)
        elif tag == "table":
            self.open[-1].append(_table(self.tables.pop()))
        self.open[-1].append(self.BREAKS.get(tag, ""))

    def handle_data(self, data):
        if not self.skip and not data.startswith('<meta name="robots"'):  # the state's template leaks it
            self.open[-1].append(re.sub(r"\s+", " ", data))
            if data.strip() in ("ALLEGATION(S):", "INVESTIGATION FINDINGS:"):
                self.in_allegations = data.strip() == "ALLEGATION(S):"


def _clean(text: str, unwrap: bool = False) -> str:
    lines: list[str] = []
    for line in filter(None, (" ".join(line.split()) for line in text.split("\n"))):
        # Some inspectors press Enter in the middle of a sentence.
        if unwrap and lines and line[0].islower() and lines[-1][-1] not in f".:;?!{ITEM}":
            lines[-1] += f" {line}"
        else:
            lines.append(line)
    return "\n".join(line for line in lines if line != ITEM)


def _is_line_numbers(cell: str) -> bool:
    """The form prints 1, 2, 3... beside each box."""
    numbers = cell.split("\n")
    return len(numbers) > 2 and all(
        a.isdecimal() and b.isdecimal() and int(b) == int(a) + 1
        for a, b in zip(numbers, numbers[1:], strict=False)
    )


def _table(rows: list[list[str]]) -> str:
    if rows and "DEFICIENCIES" in rows[0]:
        return _deficiencies(rows[1:])
    text = ""
    for row in rows:
        for before, cell in zip(["", *row], row, strict=False):
            text += (" " if before.endswith(":") else "\n") + cell
    return text


def _deficiencies(rows: list[list[str]]) -> str:
    """Each citation is a row with its type, then rows that carry on both columns, often mid-sentence."""
    citations: list[list[str]] = []
    for kind, *cells in filter(None, rows):
        # Normally line numbers, deficiency, line numbers, plan. A few have a spare cell.
        deficiency, plan = (" ".join(filter(None, part)) for part in (cells[:2], cells[2:]))
        if kind or not citations:
            citations.append([kind, deficiency, plan])
        else:
            citations[-1][1] = _carry_on(citations[-1][1], deficiency)
            citations[-1][2] = _carry_on(citations[-1][2], plan)
    lines = []
    for kind, deficiency, plan in citations:
        if kind or deficiency or plan:
            lines += [kind, "DEFICIENCIES", deficiency, "PLAN OF CORRECTIONS(POCs)", plan]
    return "\n".join(lines)


def _carry_on(text: str, more: str) -> str:
    return text + ("\n" if text.endswith((".", ":", "?", "!")) else " ") + more


def report_text(page: str) -> str:
    parser = _Text()
    parser.feed(page)
    parser.close()
    return _clean("".join(parser.open[0]))


def read_report(content: bytes, license: str) -> tuple[str, str, str]:
    """Its key, date and text. Raises ValueError if this is not one of the license's reports."""
    page = content.decode("utf-8", "replace")
    title = re.search(r"<title>\s*(\S+)\s*</title>", page)
    if not title or not title[1].startswith(f"{license}-"):
        raise ValueError("not a report of this license")
    try:
        text = report_text(page)
    except IndexError:
        raise ValueError("its tables are broken") from None
    # The title has a date too, but it is often a day or more after the visit.
    day = re.search(r"^Report Date: (\S+)$", text, re.MULTILINE)
    if not day:
        raise ValueError("it has no report date")
    return title[1], datetime.strptime(day[1], "%m/%d/%Y").date().isoformat(), text


def due(db: sqlite3.Connection) -> list[tuple[str, str, dict]]:
    """Licenses to read, as (license, facility id, the state's row)."""
    rows = db.execute(
        "SELECT c.license, i.facility_id, c.data, l.seen, l.failed_at FROM cdss_rcfe c"
        " JOIN facility_ids i ON i.id_type = 'cdss_license' AND i.id_value = c.license"
        " JOIN facilities f ON f.id = i.facility_id"
        " LEFT JOIN cdss_report_lists l ON l.license = c.license"
        " WHERE c.removed_from_source_at IS NULL"
        # News first, then the first load (open homes before closed ones). Ones that failed go last, the
        # longest ago first, so they can't stop every run at the same place.
        " ORDER BY l.failed_at IS NOT NULL, l.failed_at, l.seen IS NULL, f.status = 'closed', c.license"
    )
    found = []
    for row in rows:
        data = json.loads(row["data"])
        # No visits means no reports, so there is nothing to ask for.
        changed = row["seen"] != _seen(data) and (row["seen"] or data["All Visit Dates"])
        if changed or row["failed_at"]:
            found.append((row["license"], row["facility_id"], data))
    return found


def _seen(data: dict) -> str:
    return json.dumps([data[name] for name in WATCHED])


def read_license(
    db: sqlite3.Connection, r2, fetcher: Fetcher, license: str, facility_id: str, data: dict
) -> list[str]:
    """Reads every report the state lists. Returns what went wrong; then the license stays due."""
    found, keys, problems, index = [], set(), [], 0
    (before,) = db.execute(
        "SELECT count(*) FROM cdss_reports WHERE license = ? AND removed_from_source_at IS NULL", (license,)
    ).fetchone()
    while len(problems) < MAX_BAD_PAGES:
        url = URL.format(license=license, index=index)
        index += 1
        try:
            response = fetcher.get(url)
        except CircuitOpen:
            raise
        except FetchError as error:
            if error.status == 400:  # "Index out of range of report list"
                if len(keys) < before:  # reports are gone, so make sure: ask once more
                    before, index = 0, index - 1
                    continue
                break
            problems.append(f"{license}, report {index}: {error}")
            continue
        release = snapshot(
            db, r2, "cdss_reports", response.content, "html", url=url, headers=response.headers
        )
        try:
            report = read_report(response.content, license)
        except ValueError as error:
            with db:
                db.execute("UPDATE source_releases SET status = 'failed' WHERE id = ?", (release.id,))
            problems.append(f"{license}, report {index}: {error}")
            continue
        found.append((report, release, url))
        if report[0] in keys:
            # Reports are numbered by their place, so another one may have slipped past us.
            problems.append(f"{license}, report {index}: the list moved while we read it")
        keys.add(report[0])
    if not keys and not problems and data["All Visit Dates"]:
        # In 263 licenses with visits, none had an empty list. So don't turn an error into "no reports".
        problems.append(f"{license}: it has visits, but the state listed no reports")
    read_before = db.execute(
        "SELECT 1 FROM cdss_report_lists WHERE license = ? AND read_at IS NOT NULL", (license,)
    ).fetchone()
    with db:  # all at once: the page builders run meanwhile, and must not see half a list
        # One that was read before can have a page, so it keeps its last whole list until a read works.
        for report, release, url in [] if problems and read_before else found:
            _save_report(db, license, facility_id, report, release, url)
        if problems:
            db.execute(
                "INSERT INTO cdss_report_lists (license, failed_at) VALUES (?, ?)"
                " ON CONFLICT DO UPDATE SET failed_at = excluded.failed_at",
                (license, _now()),
            )
        else:
            _save_list(db, license, facility_id, data, keys)
    return problems


def _save_report(db: sqlite3.Connection, license: str, facility_id: str, report, release, url: str) -> None:
    key, day, text = report
    sha256, now = hashlib.sha256(text.encode()).hexdigest(), _now()
    old = db.execute("SELECT document_id FROM cdss_reports WHERE report_key = ?", (key,)).fetchone()
    # The same text can come back at another place in the list, so its address is kept current.
    (document_id,) = db.execute(
        "INSERT INTO source_documents (facility_id, release_id, kind, source_key, source_url, r2_key,"
        " report_date, fetched_at, text_sha256, text_body, sentences)"
        " VALUES (?, ?, 'cdss_report', ?, ?, ?, ?, ?, ?, ?, ?)"
        " ON CONFLICT (kind, source_key, text_sha256) DO UPDATE SET release_id = excluded.release_id,"
        " source_url = excluded.source_url, r2_key = excluded.r2_key, fetched_at = excluded.fetched_at"
        " RETURNING id",
        (
            *(facility_id, release.id, key, url, release.r2_key, day, now, sha256, text),
            json.dumps(number_sentences(text), ensure_ascii=False),
        ),
    ).fetchone()
    db.execute(
        "INSERT INTO cdss_reports (report_key, license, document_id) VALUES (?, ?, ?)"
        " ON CONFLICT DO UPDATE SET document_id = excluded.document_id, removed_from_source_at = NULL",
        (key, license, document_id),
    )
    db.execute("UPDATE source_releases SET status = 'loaded' WHERE id = ?", (release.id,))
    if old is None or old["document_id"] != document_id:
        _mark_changed(db, facility_id, now)


def _save_list(db: sqlite3.Connection, license: str, facility_id: str, data: dict, keys: set[str]) -> None:
    """The whole list was read: this is the checkpoint."""
    now = _now()
    type_a, type_b = (sum(int(data[name]) for name in names) for names in (TYPE_A, TYPE_B))
    listed = db.execute(
        "SELECT report_key FROM cdss_reports WHERE license = ? AND removed_from_source_at IS NULL",
        (license,),
    ).fetchall()
    db.executemany(
        "UPDATE cdss_reports SET removed_from_source_at = ? WHERE report_key = ?",
        [(now, key) for (key,) in listed if key not in keys],
    )
    db.execute(
        "INSERT OR REPLACE INTO cdss_report_lists"
        " (license, seen, published_reports, type_a, type_b, read_at) VALUES (?, ?, ?, ?, ?, ?)",
        (license, _seen(data), len(keys), type_a, type_b, now),
    )
    _mark_changed(db, facility_id, now)


def _mark_changed(db: sqlite3.Connection, facility_id: str, now: str) -> None:
    db.execute("UPDATE facilities SET data_changed_at = ? WHERE id = ?", (now, facility_id))


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def update(db: sqlite3.Connection, r2, fetcher: Fetcher, *, max_minutes: float | None = None) -> JobResult:
    """Fails only if it had to stop. One broken report must not make the whole source look late."""
    waiting = due(db)
    if max_minutes is None:
        max_minutes = CATCH_UP_MINUTES if len(waiting) > CATCH_UP_OVER else MAX_MINUTES
    # Not monotonic(), which stands still while the Mac sleeps: the run could then last into the next one.
    stop_at = time.time() + max_minutes * 60
    done, bad_in_a_row, problems, ok = 0, 0, [], True
    for license, facility_id, data in waiting:
        if time.time() >= stop_at:
            break
        try:
            wrong = read_license(db, r2, fetcher, license, facility_id, data)
        except CircuitOpen as error:
            ok = False
            problems.append(f"Stopped at {license}: {error}")
            break
        problems += wrong
        done += not wrong
        bad_in_a_row = bad_in_a_row + 1 if wrong else 0
        if bad_in_a_row == MAX_BAD_LICENSES:
            ok = False
            problems.append(f"Stopped: {MAX_BAD_LICENSES} licenses in a row failed")
            break
    message = f"Read the reports of {done} licenses. {len(waiting) - done} are still waiting."
    return JobResult(ok=ok, message="\n".join([message, *problems]))


def run(ctx: JobContext) -> JobResult:
    parser = argparse.ArgumentParser(prog="cdss_reports")
    parser.add_argument("--max-minutes", type=float)
    options = parser.parse_args(ctx.args)
    LOCK.parent.mkdir(parents=True, exist_ok=True)
    with open(LOCK, "w") as lock:
        try:
            # launchd never starts a job twice, but one may be running by hand.
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return JobResult(message="Read nothing: another run is still going.")
        db = workdb.connect()
        try:
            return update(db, r2_client(), Fetcher(), max_minutes=options.max_minutes)
        finally:
            db.close()
