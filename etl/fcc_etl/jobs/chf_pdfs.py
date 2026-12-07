"""The state's reports behind each nursing home penalty, from Cal Health Find.

    python -m fcc_etl run chf_pdfs [--max-minutes N]

After cdph_sea and crosswalk. Reads the page of every new or changed penalty, at least 3 seconds apart (the
Fetcher's rule for cdph.ca.gov). Each page is a checkpoint: a run stops after N minutes, and the next one goes
on from there. The first load is about 6,100 pages, so about 6 runs of 2 hours.

A page holds its PDF in a hidden field. We keep only what the inspector wrote. The form around it has the day
we downloaded it, so with that the same report would look new every time.
"""

import argparse
import base64
import hashlib
import html
import json
import re
import sqlite3
import time
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from urllib.parse import urlencode

import pymupdf

from fcc_etl import workdb
from fcc_etl.http import CircuitOpen, Fetcher, FetchError
from fcc_etl.jobs import JobContext, JobResult
from fcc_etl.robots import BlockedURL
from fcc_etl.sentences import number_sentences
from fcc_etl.snapshot import r2_client, snapshot

URL = "https://www.cdph.ca.gov/Programs/CHCQ/LCP/CalHealthFind/Pages/{page}.aspx?{query}"
MAX_MINUTES = 120
MAX_FAILED = 5
"""In a row. Then the site is broken or doesn't want us, so the run stops. Pages that also failed last time
don't count: a few may never be readable."""
MAX_WITHOUT_FIELD = 10
"""In a row. Then the state has probably changed its pages, and these may well have a PDF."""
RECHECK_DAYS, RECHECK_UNTIL_DAYS = 30, 365
"""A report can go online after its penalty, so we look again every 30 days in the penalty's first year."""


@dataclass(frozen=True)
class Form:
    """Where a printed form has the inspector's text, in points from the page's top left corner."""

    kind: str
    title: str
    left: float
    right: float
    top: float
    first_top: float
    """The same on page 1, which can have a taller heading."""
    bottom: float
    date: tuple[float, float, float, float]


NOTICE = Form("chf_1424", "SECTION 1424 NOTICE", 105, 514, 62, 411, 622, (350, 88, 612, 106))
# The columns on either side have the finding's code, and the home's plan to fix it.
DEFICIENCIES = Form("chf_2567", "STATEMENT OF DEFICIENCIES", 65, 284, 200, 200, 702, (465, 78, 612, 96))
FORMS = {
    "STATE_PENALTY_1424": NOTICE,
    "ASPEN_STATE_2567": DEFICIENCIES,
    "STATE_PENALTY_2567": DEFICIENCIES,  # no PDF field on any we saw in December 2026
}
NEVER_HAS_FIELD = "STATE_PENALTY_2567"
LINE_HEIGHT = 11.2


class Unreadable(ValueError):
    """The state sent a PDF, but not one we can use. Downloading it again won't help."""


def find_pdf(page: str, content: bytes) -> bytes | None:
    """The PDF in a Cal Health Find page, if it has one. Raises ValueError if this is some other page."""
    text = content.decode("utf-8", "replace")
    title = re.search(r"<title>\s*(.*?)\s*</title>", text, re.DOTALL)
    if not title or title[1] != page:
        raise ValueError("not a report page")
    field = re.search(r'<input\b[^>]*\bid="[^"]*hfpdf"[^>]*>', text)
    value = field and re.search(r'\bvalue="([^"]+)"', field[0])
    return base64.b64decode(html.unescape(value[1]), validate=True) if value else None


def read_pdf(form: Form, report: str, pdf: bytes) -> tuple[str, str] | None:
    """The report's date and text, or None for an empty form: the state sends one when it has no report.

    Raises Unreadable if it's not the report we asked for, or we can't read it.
    """
    try:
        with pymupdf.open(stream=pdf, filetype="pdf") as document:
            pages = [(page.get_text(), _lines(page, form)) for page in document]
            day = re.search(r"\d+/\d+/\d{4}", document[0].get_text(clip=form.date))
    except (pymupdf.mupdf.FzErrorBase, RuntimeError, ValueError, IndexError) as error:
        raise Unreadable(f"not a readable PDF: {error}") from None
    if not pages or not all(form.title in everything for everything, _ in pages):
        raise Unreadable("not the form we know")
    text = _join([lines for _, lines in pages], form.right)
    if report not in pages[0][0].split():
        if text or day:
            raise Unreadable("the PDF is another report")
        return None
    if not text or not day:
        raise Unreadable("the PDF has no text or no date")
    return datetime.strptime(day[0], "%m/%d/%Y").date().isoformat(), text


def _lines(page: pymupdf.Page, form: Form) -> list[tuple[float, list[dict]]]:
    """The inspector's lines, as (distance from the top, characters)."""
    top = form.top if page.number else form.first_top
    found = []
    for block in page.get_text("rawdict", flags=pymupdf.TEXT_PRESERVE_WHITESPACE)["blocks"]:
        for line in block["lines"]:
            # By character, because text in the next column can touch ours.
            chars = [char for span in line["spans"] for char in span["chars"]]
            chars = [char for char in chars if form.left <= char["bbox"][0] < form.right]
            if top <= line["bbox"][1] < form.bottom and _text(chars).strip():
                found.append((chars[0]["origin"][1], chars))
    return sorted(found, key=lambda line: line[0])


def _join(pages: list[list[tuple[float, list[dict]]]], right: float) -> str:
    """Undoes the form's line wrapping, so there is one paragraph or list item per line."""
    text, before = "", None
    for lines in pages:
        for number, (y, chars) in enumerate(lines):
            line = _text(chars)
            if before:
                gap = number > 0 and y - before[0] > LINE_HEIGHT * 1.5
                if gap or _pressed_enter(text, before[1], line, chars, right):
                    # Some inspectors press Enter in the middle of a sentence.
                    middle = line.lstrip()[0].islower() and text.rstrip()[-1] not in ".:;?!"
                    text += " " if middle else "\n"
            text += line
            before = y, chars
    return "\n".join(filter(None, (" ".join(line.split()) for line in text.split("\n"))))


def _pressed_enter(text: str, before: list[dict], line: str, chars: list[dict], right: float) -> bool:
    """Whether the writer ended the line before this one, and not the form's edge."""
    last = next(char for char in reversed(before) if char["c"].strip())
    start = len(line) - len(line.lstrip())
    word = chars[start : start + len(line.split()[0])]
    room = right - last["bbox"][2] - (word[-1]["bbox"][2] - word[0]["bbox"][0])
    if room > 10:  # the word would have fitted: in 26 reports, 7 or less if it was wrapped, else 13 or more
        return True
    # A wrapped line keeps its space, unless it was cut after a hyphen or inside a web address. Never join
    # anything else without one: "4" and "12/14/2019" would make a new number.
    return not (text[-1].isspace() or line[0].isspace() or re.search(r"-$|://\S*$", text))


def _text(chars: list[dict]) -> str:
    return "".join(char["c"] for char in chars)


def due(db: sqlite3.Connection, now: datetime) -> list[sqlite3.Row]:
    """Pages to look at: new and changed penalties of homes we have, the newest first. Ones that failed go
    last, the longest ago first, so they can't stop every run at the same place."""
    return db.execute(
        "SELECT p.url_pt1 AS page, p.url_pt2 AS parameter, p.url_pt3 AS report, i.facility_id,"
        " c.status, max(p.id) AS penalty_row FROM cdph_penalties p"
        " JOIN facility_ids i ON i.id_type = 'cdph_facid' AND i.id_value = p.cdph_facid"
        " LEFT JOIN chf_pages c ON c.page = p.url_pt1 AND c.report = p.url_pt3"
        " WHERE p.replaced_on IS NULL AND p.removed_from_source_at IS NULL AND p.url_pt3 IS NOT NULL"
        " AND p.url_pt1 IS NOT NULL AND p.url_pt2 IS NOT NULL"
        " GROUP BY p.url_pt1, p.url_pt3"
        " HAVING c.status IS NULL OR c.status = 'failed' OR max(p.id) > c.penalty_row"
        " OR (c.status IN ('no PDF online', 'unreadable') AND c.checked_at < ? AND max(p.issue_date) > ?)"
        " ORDER BY c.status IS 'failed', iif(c.status = 'failed', c.checked_at, NULL),"
        " max(p.issue_date) DESC, p.url_pt3",
        (
            _iso(now - timedelta(days=RECHECK_DAYS)),
            (now - timedelta(days=RECHECK_UNTIL_DAYS)).date().isoformat(),
        ),
    ).fetchall()


def read_page(db: sqlite3.Connection, r2, fetcher: Fetcher, row: sqlite3.Row) -> tuple[str, bool]:
    """Returns the page's new status, and whether it had the PDF field. Raises Unreadable,
    ValueError, FetchError or BlockedURL."""
    form = FORMS.get(row["page"])
    if not form:
        raise ValueError("a page type we don't know")
    url = URL.format(page=row["page"], query=urlencode({row["parameter"]: row["report"]}))
    response = fetcher.get(url)
    pdf = find_pdf(row["page"], response.content)
    if not pdf:
        _save(db, row, "no PDF online")
        return "no PDF online", False
    release = snapshot(db, r2, "chf", pdf, "pdf", url=url, headers=response.headers)
    try:
        found = read_pdf(form, row["report"], pdf)
    except Unreadable:
        with db:
            db.execute("UPDATE source_releases SET status = 'failed' WHERE id = ?", (release.id,))
        raise
    if not found:
        with db:
            db.execute("UPDATE source_releases SET status = 'loaded' WHERE id = ?", (release.id,))
        _save(db, row, "no PDF online")
        return "no PDF online", True
    day, text = found
    now = _iso(datetime.now(UTC))
    with db:
        (document_id,) = db.execute(
            "INSERT INTO source_documents (facility_id, release_id, kind, source_key, source_url, r2_key,"
            " report_date, fetched_at, text_sha256, text_body, sentences)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            " ON CONFLICT (kind, source_key, text_sha256) DO UPDATE SET facility_id = excluded.facility_id,"
            " release_id = excluded.release_id, r2_key = excluded.r2_key, report_date = excluded.report_date,"
            " fetched_at = excluded.fetched_at RETURNING id",
            (
                *(row["facility_id"], release.id, form.kind, row["report"], url, release.r2_key, day, now),
                *(hashlib.sha256(text.encode()).hexdigest(), text),
                json.dumps(number_sentences(text), ensure_ascii=False),
            ),
        ).fetchone()
        db.execute("UPDATE source_releases SET status = 'loaded' WHERE id = ?", (release.id,))
    _save(db, row, "read", document_id=document_id)
    return "read", True


def _save(
    db: sqlite3.Connection,
    row: sqlite3.Row,
    status: str,
    *,
    problem: str | None = None,
    document_id: int | None = None,
) -> None:
    """The checkpoint."""
    now = _iso(datetime.now(UTC))
    with db:
        old = db.execute(
            "SELECT status, document_id FROM chf_pages WHERE page = ? AND report = ?",
            (row["page"], row["report"]),
        ).fetchone()
        db.execute(
            "INSERT INTO chf_pages (page, report, status, problem, document_id, penalty_row, checked_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET status = excluded.status,"
            " problem = excluded.problem, document_id = coalesce(excluded.document_id, document_id),"
            " penalty_row = excluded.penalty_row, checked_at = excluded.checked_at",
            (row["page"], row["report"], status, problem, document_id, row["penalty_row"], now),
        )
        if not old or old["status"] != status or (document_id and old["document_id"] != document_id):
            db.execute("UPDATE facilities SET data_changed_at = ? WHERE id = ?", (now, row["facility_id"]))


def _iso(time: datetime) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ")


def update(db: sqlite3.Connection, r2, fetcher: Fetcher, *, max_minutes: float = MAX_MINUTES) -> JobResult:
    """Not ok only if the run had to stop early."""
    stop_at = time.monotonic() + max_minutes * 60
    waiting = due(db, datetime.now(UTC))
    counts = dict.fromkeys(("read", "no PDF online", "unreadable", "failed"), 0)
    bad: list[sqlite3.Row] = []  # in a row
    without_field: list[sqlite3.Row] = []
    problems, stopped = [], None
    for row in waiting:
        if time.monotonic() >= stop_at:
            break
        has_field, problem = True, None
        try:
            status, has_field = read_page(db, r2, fetcher, row)
        except CircuitOpen as error:
            stopped = str(error)
            break
        except Unreadable as error:
            status, problem = "unreadable", str(error)
        except (FetchError, BlockedURL, ValueError) as error:
            status, problem = "failed", str(error)
            if isinstance(error, BlockedURL):
                stopped = problem
        if status != "read":
            problems.append(f"{row['page']} {row['report']}: {problem or status}")
        if problem:
            _save(db, row, status, problem=problem)
            if row["status"] not in ("failed", "unreadable"):
                bad.append(row)
        else:
            bad = []
        if has_field:
            without_field = []
        elif row["status"] != "no PDF online" and row["page"] != NEVER_HAS_FIELD:
            without_field.append(row)
        counts[status] += 1
        if stopped:
            break
        if len(bad) == MAX_FAILED:
            stopped = f"{MAX_FAILED} pages in a row failed"
        elif len(without_field) == MAX_WITHOUT_FIELD:
            stopped = f"{MAX_WITHOUT_FIELD} pages in a row had no PDF field. Did the state change its pages?"
        if stopped:
            # Something bigger is wrong, so these must all be tried again.
            for each in bad or without_field:
                _save(db, each, "failed", problem=stopped)
            break
    message = (
        f"Read {counts['read']} reports. {counts['no PDF online']} have no PDF online,"
        f" {counts['unreadable']} can't be read, {counts['failed']} failed."
        f" {len(waiting) - sum(counts.values())} are left."
    )
    ending = [f"Stopped: {stopped}"] if stopped else []
    return JobResult(ok=not stopped, message="\n".join([message, *problems, *ending]))


def run(ctx: JobContext) -> JobResult:
    parser = argparse.ArgumentParser(prog="chf_pdfs")
    parser.add_argument("--max-minutes", type=float, default=MAX_MINUTES)
    options = parser.parse_args(ctx.args)
    db = workdb.connect()
    try:
        return update(db, r2_client(), Fetcher(), max_minutes=options.max_minutes)
    finally:
        db.close()
