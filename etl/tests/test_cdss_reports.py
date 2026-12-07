import hashlib
import json
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest
import requests

from fcc_etl import workdb
from fcc_etl.http import CircuitOpen, FetchError
from fcc_etl.jobs import cdss_reports

# Two pages of a real report, with people's names changed.
COMPLAINT = (Path(__file__).parent / "fixtures" / "cdss_reports" / "complaint.html").read_bytes()
ATRIA, OTHER = "415600980", "100000001"


def report(license, name, text="All good."):
    page = f"<title>{license}-{name}</title><b>Report Date:</b> <font>05/15/2026</font><br />{text}"
    return page.encode()


class State:
    """Stands in for the state's website and for R2. A report that is a number is an HTTP error."""

    def __init__(self):
        self.reports, self.asked, self.glitches = {}, [], {}

    def get(self, url):
        query = parse_qs(urlsplit(url).query)
        license, index = query["facNum"][0], int(query["inx"][0])
        self.asked.append((license, index))
        listed = self.reports.get(license, [])
        page = listed[index] if index < len(listed) else 400
        page = self.glitches.pop(index, page)  # once
        if isinstance(page, int):
            raise FetchError(f"HTTP {page}", page)
        response = requests.Response()
        response.status_code, response._content = 200, page
        return response

    def put_object(self, **_):
        pass


@pytest.fixture
def db(tmp_path):
    conn = workdb.connect(tmp_path / "work.sqlite")
    with conn:
        conn.execute(
            "INSERT INTO source_releases (id, source, url, sha256, bytes, fetched_at, r2_key, status)"
            " VALUES (1, 'cdss', '', '', 0, '', '', 'loaded')"
        )
    yield conn
    conn.close()


@pytest.fixture
def state():
    return State()


def license_row(db, license, visits="05/15/2026", **counts):
    data = dict.fromkeys(cdss_reports.WATCHED, "0") | {"All Visit Dates": visits}
    data = json.dumps(data | {name.replace("_", " "): count for name, count in counts.items()})
    with db:
        db.execute(
            "INSERT INTO cdss_rcfe (license, data, first_seen_release_id, last_seen_release_id)"
            " VALUES (?, ?, 1, 1) ON CONFLICT DO UPDATE SET data = excluded.data",
            (license, data),
        )
        db.execute(
            "INSERT OR IGNORE INTO facilities (id, kind, scope, slug, name, state, status)"
            " VALUES (?1, 'rcfe', 'ca_full', ?1, ?1, 'ca', 'open')",
            (license,),
        )
        db.execute(
            "INSERT OR IGNORE INTO facility_ids (id_type, id_value, facility_id, source)"
            " VALUES ('cdss_license', ?1, ?1, 'cdss')",
            (license,),
        )


def update(db, state, **options):
    state.asked = []
    return cdss_reports.update(db, state, state, **options)


def lists(db):
    rows = db.execute("SELECT license, published_reports, type_a, type_b FROM cdss_report_lists ORDER BY 1")
    return [tuple(row) for row in rows]


def test_a_report_is_stored_as_text_with_numbered_sentences(db, state):
    license_row(db, ATRIA)
    state.reports[ATRIA] = [COMPLAINT]
    assert update(db, state).ok

    doc = db.execute("SELECT * FROM source_documents").fetchone()
    assert (doc["kind"], doc["facility_id"], doc["report_date"]) == ("cdss_report", ATRIA, "2024-09-12")
    assert doc["text_sha256"] == hashlib.sha256(doc["text_body"].encode()).hexdigest()

    sentences = json.loads(doc["sentences"])
    assert [s["id"] for s in sentences] == [f"s{n}" for n in range(1, len(sentences) + 1)]
    texts = [s["text"] for s in sentences]
    assert all(text in doc["text_body"] for text in texts)
    # The line numbers are gone, and each allegation and citation keeps its place.
    start = texts.index("ALLEGATION(S):")
    assert texts[start + 1 : start + 3] == [
        "Staff do not ensure that resident's records contain correct information",
        "INVESTIGATION FINDINGS:",
    ]
    start = texts.index("Under Appeal")
    assert texts[start : start + 7] == [
        *("Under Appeal", "Type B", "09/18/2024", "Section Cited", "CCR", "87506(a)", "DEFICIENCIES"),
    ]
    # The form breaks this sentence over two boxes.
    assert (
        "The administrator will provide a copy of the plan and training records to CCL by 9/18/2024." in texts
    )


def test_only_changed_licenses_are_read_again(db, state):
    license_row(db, ATRIA, Inspect_TypeA="1", Other_TypeA="2", Complaint_Type_B="4")
    license_row(db, OTHER)
    license_row(db, "100000002", visits="")
    state.reports = {ATRIA: [report(ATRIA, "a"), report(ATRIA, "b")], OTHER: [report(OTHER, "a")]}
    assert update(db, state).ok
    assert state.asked == [(OTHER, 0), (OTHER, 1), (ATRIA, 0), (ATRIA, 1), (ATRIA, 2)]
    assert lists(db) == [(OTHER, 1, 0, 0), (ATRIA, 2, 3, 4)]

    update(db, state)
    assert state.asked == []

    # A new report comes first in the list, b is corrected, and a is gone.
    license_row(db, ATRIA, Inspect_TypeA="1", Other_TypeA="2", Complaint_Type_B="5")
    license_row(db, OTHER, visits="06/01/2026, 05/15/2026")
    state.reports[ATRIA] = [report(ATRIA, "c"), report(ATRIA, "b", "Corrected.")]
    state.reports[OTHER].insert(0, report(OTHER, "new"))
    assert update(db, state).ok
    assert lists(db) == [(OTHER, 2, 0, 0), (ATRIA, 2, 3, 5)]
    now = db.execute(
        "SELECT r.report_key, d.source_url, d.text_body LIKE '%Corrected.%', r.removed_from_source_at IS NULL"
        " FROM cdss_reports r JOIN source_documents d ON d.id = r.document_id ORDER BY 1"
    )
    assert [(key, url[-1], *rest) for key, url, *rest in now] == [
        (f"{OTHER}-a", "1", 0, 1),
        (f"{OTHER}-new", "0", 0, 1),
        (f"{ATRIA}-a", "0", 0, 0),
        (f"{ATRIA}-b", "1", 1, 1),
        (f"{ATRIA}-c", "0", 0, 1),
    ]
    kept = db.execute("SELECT count(*) FROM source_documents WHERE source_key = ?", (f"{ATRIA}-b",))
    assert kept.fetchone()[0] == 2  # the old text too


def test_a_run_out_of_time_goes_on_from_the_last_finished_license(db, state, monkeypatch):
    for license in (OTHER, ATRIA):
        license_row(db, license)
        state.reports[license] = [report(license, "a")]
    monkeypatch.setattr(cdss_reports.time, "monotonic", lambda: len(state.asked))  # 1 second each
    assert "1 are still waiting" in update(db, state, max_minutes=1 / 60).message
    assert state.asked == [(OTHER, 0), (OTHER, 1)]
    update(db, state, max_minutes=1 / 60)
    assert state.asked == [(ATRIA, 0), (ATRIA, 1)]


@pytest.mark.parametrize(
    ("listed", "stored"),
    [
        ([report(ATRIA, "a"), 500, report(ATRIA, "c")], 2),
        ([b"<title>Request Rejected</title>"] * 9, 0),
        ([], 0),  # it has visits, so an empty list is an error
    ],
)
def test_an_unreadable_list_is_never_counted_and_is_tried_again(db, state, listed, stored):
    license_row(db, ATRIA)
    state.reports[ATRIA] = listed
    assert f"\n{ATRIA}" in update(db, state).message
    assert lists(db) == [(ATRIA, None, None, None)]
    assert db.execute("SELECT count(*) FROM cdss_reports").fetchone()[0] == stored

    state.reports[ATRIA] = [report(ATRIA, "a"), report(ATRIA, "b"), report(ATRIA, "c")]
    assert update(db, state).ok
    assert lists(db) == [(ATRIA, 3, 0, 0)]


def test_a_run_fails_only_if_it_had_to_stop(db, state, monkeypatch):
    bad = [f"10000000{n}" for n in range(1, 6)]
    for license in bad[:4]:
        license_row(db, license)
    result = update(db, state)
    assert result.ok and all(license in result.message for license in bad[:4])
    failed = db.execute("SELECT count(*) FROM cdss_report_lists WHERE failed_at IS NOT NULL")
    assert failed.fetchone()[0] == 4

    license_row(db, bad[4])
    result = update(db, state)
    assert not result.ok and "5 licenses in a row failed" in result.message

    def closed(url):
        raise CircuitOpen("the site is down")

    monkeypatch.setattr(state, "get", closed)
    result = update(db, state)
    assert not result.ok and "Stopped at" in result.message


def test_a_list_that_moves_or_ends_early_loses_no_report(db, state):
    license_row(db, ATRIA)
    state.reports[ATRIA] = [report(ATRIA, "a"), report(ATRIA, "b")]
    state.glitches = {1: report(ATRIA, "a")}
    result = update(db, state)
    assert "the list moved" in result.message
    assert lists(db) == [(ATRIA, None, None, None)]
    assert update(db, state).ok

    license_row(db, ATRIA, Other_TypeA="1")
    state.glitches = {1: 400}
    assert update(db, state).ok
    assert lists(db) == [(ATRIA, 2, 1, 0)]


def test_list_items_and_headings_stay_apart_but_wrapped_lines_are_joined():
    page = """<b>ALLEGATION(S):</b><table><tr><td>staff yelled<br>staff left</td></tr></table>
    <b>INVESTIGATION FINDINGS:</b><table><tr><td>Plan of Correction</td></tr><tr><td>the staff<br>will fix:
    <ul><li>no smoke alarm</li><li>no first aid kit</li></ul>and then<br>call us</td></tr></table>"""
    assert cdss_reports.report_text(page).split("\n") == [
        *("ALLEGATION(S):", "staff yelled", "staff left", "INVESTIGATION FINDINGS:", "Plan of Correction"),
        *("the staff will fix:", "no smoke alarm", "no first aid kit", "and then call us"),
    ]
