import base64
import io
import json
from pathlib import Path
from types import SimpleNamespace

import pymupdf
import pytest
import requests
from requests.adapters import BaseAdapter

from fcc_etl import http, workdb
from fcc_etl.http import Fetcher
from fcc_etl.jobs import chf_pdfs

# Real PDFs from December 2026. The state sends the empty one when it has no report.
NOTICE, DEFICIENCIES, EMPTY = (
    (Path(__file__).parent / "fixtures" / "chf" / f"{name}.pdf").read_bytes()
    for name in ("notice", "deficiencies", "empty")
)
PAGES = "https://www.cdph.ca.gov/Programs/CHCQ/LCP/CalHealthFind/Pages/"
P1424, P2567 = "STATE_PENALTY_1424", "ASPEN_STATE_2567"
HOME = "110000863"


def page(name, pdf=None):
    value = base64.b64encode(pdf or b"").decode()
    field = f'<input type="hidden" name="x$hfpdf" id="x_hfpdf" value="{value}" />' if pdf else ""
    return f"<title>\r\n\t{name}\r\n</title>{field}".encode()


def printed_later(pdf):
    """The same report downloaded on another day: new bytes, and a new date at the top of the form."""
    with pymupdf.open(stream=pdf) as document:
        for each in document:
            each.insert_text((431, 18), "PRINTED: 01/31/2027", fontsize=10)
        return document.tobytes()


class State(BaseAdapter):
    """Stands in for cdph.ca.gov, R2 and the clock. `pages` is report -> content, or an HTTP status."""

    def __init__(self):
        super().__init__()
        self.now, self.pages, self.asked, self.times = 1_800_000_000.0, {}, [], []

    def send(self, request, **_):
        self.asked.append(request.url)
        self.times.append(self.now)
        content = self.pages.get(request.url.rpartition("=")[2], 404)
        response = requests.Response()
        response.url, response.request = request.url, request
        response.status_code = content if isinstance(content, int) else 200
        response.raw = io.BytesIO(b"" if isinstance(content, int) else content)
        return response

    def close(self):
        pass

    def put_object(self, **_):
        pass

    def time(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


@pytest.fixture
def state(monkeypatch):
    state = State()
    monkeypatch.setattr(http, "time", state)
    return state


@pytest.fixture
def db(tmp_path):
    conn = workdb.connect(tmp_path / "work.sqlite")
    with conn:
        conn.execute(
            "INSERT INTO source_releases (id, source, url, sha256, bytes, fetched_at, r2_key, status)"
            " VALUES (1, 'cdph', '', '', 0, '', '', 'loaded')"
        )
        conn.execute(
            "INSERT INTO facilities (id, kind, scope, slug, name, state, status)"
            " VALUES ('home', 'snf', 'ca_full', 'home', 'Home', 'CA', 'open')"
        )
        conn.execute(
            "INSERT INTO facility_ids (id_type, id_value, facility_id, source)"
            " VALUES ('cdph_facid', ?, 'home', 'cdph')",
            (HOME,),
        )
    yield conn
    conn.close()


@pytest.fixture
def update(db, state, tmp_path):
    def update(**options):
        fetcher = Fetcher(state_dir=tmp_path / "hosts")
        fetcher.session.mount("https://", state)
        state.asked, state.times = [], []
        return chf_pdfs.update(db, state, fetcher, **options)

    return update


def penalty(db, report, name=P1424, *, number=None, facid=HOME, issued="2026-09-30"):
    """A new penalty, or a change to one."""
    number = number or report
    with db:
        db.execute("UPDATE cdph_penalties SET replaced_on = issue_date WHERE penalty_number = ?", (number,))
        db.execute(
            "INSERT INTO cdph_penalties (penalty_number, cdph_facid, facility_name, facility_type,"
            " penalty_type, issue_date, url_pt1, url_pt2, url_pt3, row_hash, first_seen_on,"
            " first_seen_release_id, last_seen_release_id)"
            " VALUES (?, ?, '', 'Skilled Nursing Facility', '', ?, ?, ?, ?, '', '', 1, 1)",
            (number, facid, issued, name, "EventID" if name == P2567 else "citation_number", report),
        )


def statuses(db):
    return dict(db.execute("SELECT report, status FROM chf_pages").fetchall())


def test_new_reports_are_fetched_politely_and_stored_as_numbered_sentences(db, state, update):
    penalty(db, "030024191")
    penalty(db, "PAN211", P2567, number="810000001", issued="2026-07-16")
    penalty(db, "PAN211", P2567, number="810000002", issued="2026-07-16")  # two fines, one report
    penalty(db, "999", facid="no page on our site")
    state.pages = {"030024191": page(P1424, NOTICE), "PAN211": page(P2567, DEFICIENCIES)}
    assert update().ok

    assert state.asked == [
        "https://www.cdph.ca.gov/robots.txt",
        f"{PAGES}{P1424}.aspx?citation_number=030024191",
        f"{PAGES}{P2567}.aspx?EventID=PAN211",
    ]
    assert all(b - a >= 3 for a, b in zip(state.times, state.times[1:], strict=False))

    notice, deficiencies = db.execute("SELECT * FROM source_documents ORDER BY id").fetchall()
    assert [notice[name] for name in ("kind", "facility_id", "report_date")] == [
        "chf_1424",
        "home",
        "2026-09-30",
    ]
    assert [deficiencies[name] for name in ("kind", "report_date")] == ["chf_2567", "2023-09-13"]
    sentences = json.loads(notice["sentences"])
    assert [s["id"] for s in sentences] == [f"s{n}" for n in range(1, len(sentences) + 1)]
    texts = [s["text"] for s in sentences]
    assert texts[0] == "CLASS B CITATION -- Abuse/Facility Not Self Reported"
    # This one runs over two pages, with the form's footer and heading in between.
    assert (
        "This failure resulted in a delay with the investigation and the potential for Resident 1 to"
        " experience emotional and psychological harm."
    ) in texts
    assert not any("Signature" in text or "SECTION 1424 NOTICE" in text for text in texts)
    # The PDF has no space between these lines. Joined, they would read "2.7101/05/2023".
    texts = [s["text"] for s in json.loads(deficiencies["sentences"])]
    start = texts.index("01/03/2023 DHPPD 5.02 CNA DHPPD 2.71")
    assert texts[start + 1] == "01/05/2023 DHPPD 4.59 CNA DHPPD 2.71"

    update()
    assert state.asked == []


def test_a_changed_penalty_is_read_again_but_the_same_text_is_not_a_new_report(db, state, update):
    penalty(db, "PAN211", P2567)
    state.pages["PAN211"] = page(P2567, DEFICIENCIES)
    update()
    penalty(db, "PAN211", P2567)
    state.pages["PAN211"] = page(P2567, printed_later(DEFICIENCIES))
    assert update().ok
    assert len(state.asked) == 2
    assert db.execute("SELECT count(*) FROM source_documents").fetchone()[0] == 1
    assert db.execute("SELECT count(*) FROM source_releases WHERE source = 'chf'").fetchone()[0] == 2


def test_no_pdf_online_is_logged_and_looked_for_again_in_the_first_year(db, state, update):
    recent, old = chf_pdfs.datetime.now(chf_pdfs.UTC).date().isoformat(), "2021-01-05"
    penalty(db, "030024191", issued=recent)
    penalty(db, "900000002", issued=old)
    state.pages = {"030024191": page(P1424), "900000002": page(P1424, EMPTY)}
    result = update()
    assert result.ok
    assert f"{P1424} 030024191: no PDF online" in result.message
    assert statuses(db) == {"030024191": "no PDF online", "900000002": "no PDF online"}
    update()
    assert state.asked == []

    with db:
        db.execute("UPDATE chf_pages SET checked_at = '2026-01-01T00:00:00Z'")
    state.pages["030024191"] = page(P1424, NOTICE)
    update()
    assert statuses(db) == {"030024191": "read", "900000002": "no PDF online"}
    assert len(state.asked) == 2


def test_another_report_or_a_broken_page_is_never_stored_and_stays_due(db, state, update):
    state.pages = {
        "900000001": page(P1424, NOTICE),  # 030024191's
        "900000002": page("Error", NOTICE),
        "900000003": page(P1424, DEFICIENCIES[:37800]),
        "900000004": 404,
        "900000005": page(P1424, b"<html>"),
    }
    for report in state.pages:
        penalty(db, report)
    result = update()
    assert not result.ok
    assert "Stopped: 5 pages in a row failed" in result.message
    assert "900000001: the PDF is another report" in result.message
    assert set(statuses(db).values()) == {"failed"}
    assert db.execute("SELECT count(*) FROM source_documents").fetchone()[0] == 0
    # They are tried again, but pages we may never be able to read don't fail every run.
    assert update().ok
    assert len(state.asked) == 6
    # A PDF we have but can't read isn't downloaded again. The error page and the 404 are.
    assert sorted(statuses(db).values()) == ["failed"] * 2 + ["unreadable"] * 3
    assert update().ok
    assert len(state.asked) == 3


def test_a_run_out_of_time_goes_on_where_it_stopped(db, state, update, monkeypatch):
    for report in ("900000001", "900000002", "900000003"):
        penalty(db, report)
        state.pages[report] = page(P1424, EMPTY)
    clock = iter([0, 0, 59, 61])
    with monkeypatch.context() as patch:
        patch.setattr(chf_pdfs, "time", SimpleNamespace(monotonic=lambda: next(clock)))
        assert "1 are left" in update(max_minutes=1).message
    assert list(statuses(db)) == ["900000001", "900000002"]
    update()
    assert state.asked[1:] == [f"{PAGES}{P1424}.aspx?citation_number=900000003"]


def test_if_the_state_drops_the_pdf_field_everywhere_the_run_stops_and_believes_none_of_it(db, state, update):
    for number in range(900000010, 900000025):
        penalty(db, str(number))
        state.pages[str(number)] = page(P1424)
    result = update()
    assert not result.ok
    assert "Did the state change its pages?" in result.message
    assert list(statuses(db).values()) == ["failed"] * 10


def test_an_address_from_the_file_can_never_reach_the_data_service(db, state, update):
    penalty(db, "1", "../_vti_bin/HFCISService.svc/GetResultsByFacID")
    assert "a page type we don't know" in update().message
    assert state.asked == []
