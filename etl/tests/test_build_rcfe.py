import json
from dataclasses import replace
from datetime import date
from pathlib import Path

import pytest

from fcc_etl import workdb
from fcc_etl.build import rcfe
from fcc_etl.jobs import cdss_rcfe, cdss_reports, publish
from fcc_etl.jobs.build_rcfe import build_rcfe
from fcc_etl.sentences import number_sentences
from fcc_etl.succession import link

FIXTURES = Path(__file__).parent / "fixtures"
CDSS = FIXTURES / "cdss"
COMPLAINT = (FIXTURES / "cdss_reports" / "complaint.html").read_bytes()
OLD, NEW, CLOSED, SHORT = "415600980", "415601223", "990000001", "990000002"
TODAY = date(2026, 12, 7)
NOW = "2026-12-07T13:00:00Z"
ATRIA = "atria-at-foster-square-foster-city-ca"

FINE = """FACILITY EVALUATION REPORT
TYPE OF VISIT: POC
NARRATIVE
CCL is assessing for civil penalty of $100 per day between 3/23/2022- 3/28/2022 in the amount of $600.
DEFICIENCY INFORMATION FOR THIS PAGE: VISIT DATE: 03/29/2022
Type B
DEFICIENCIES
The family has not received the records.
PLAN OF CORRECTIONS(POCs)
Send the records.
SUPERVISORS NAME: Sam Example"""


@pytest.fixture
def db(tmp_path):
    """The real Atria licenses and two closed ones. The old Atria one has a fine and a complaint report."""
    conn = workdb.connect(tmp_path / "work.sqlite")
    with conn:
        conn.execute(
            "INSERT INTO source_releases (id, source, url, sha256, bytes, fetched_at, r2_key, status,"
            " published_date) VALUES (1, 'cdss', '', '', 0, ?, '', 'loaded', '2026-12-06')",
            (NOW,),
        )
    cdss_rcfe.load(conn, 1, (CDSS / "rcfe.csv").read_text(), NOW, accept_count=True)
    with conn:
        for license, detail in ((OLD, OLD), (NEW, NEW), (CLOSED, OLD), (SHORT, OLD)):
            cdss_rcfe._save_detail(conn, license, (CDSS / f"detail_{detail}.json").read_text(), 1)
        link(conn, NOW)
    add_report(conn, OLD, f"{OLD}-fine", "2022-03-29", FINE)
    add_report(conn, OLD, *cdss_reports.read_report(COMPLAINT, OLD))
    for license in (OLD, NEW, CLOSED, SHORT):
        read(conn, license)
    yield conn
    conn.close()


def add_report(db, license, key, day, text):
    with db:
        id = db.execute(
            "INSERT INTO source_documents (kind, source_key, source_url, report_date, fetched_at,"
            " text_sha256, text_body, sentences) VALUES ('cdss_report', ?, '', ?, ?, 'sha', ?, ?)",
            (key, day, NOW, text, json.dumps(number_sentences(text))),
        ).lastrowid
        db.execute(
            "INSERT INTO cdss_reports (report_key, license, document_id) VALUES (?, ?, ?)", (key, license, id)
        )
    return id


def read(db, license):
    """Marks a license's reports as read."""
    with db:
        db.execute(
            "INSERT INTO cdss_report_lists (license, seen, published_reports, read_at)"
            " SELECT ?1, '', count(*), ?2 FROM cdss_reports WHERE license = ?1",
            (license, NOW),
        )


def build(db, today=TODAY):
    """Every page by license number, after the same checks that publish runs."""
    result = build_rcfe(db, today)
    pages = {}
    for key, text, hash in db.execute("SELECT key, json, hash FROM page_outputs").fetchall():
        publish.KINDS["facility"].row(key, text, hash)
        page = json.loads(text)
        pages[page["ids"]["cdss_license"]] = page
    return pages, result


def test_an_owner_change_links_both_ways_and_the_new_license_never_looks_clean(db):
    pages, result = build(db)
    old, new = pages[OLD], pages[NEW]
    assert result.ok

    assert (new["status"], new["slug"], new["name"]) == ("open", ATRIA, "Atria at Foster Square")
    assert new["owner_change"]["role"] == "new"
    assert new["owner_change"]["other_slug"] == old["slug"] == f"{ATRIA}-license-{OLD}"
    assert new["owner_change"]["date"] == "2026-07-24"
    assert (old["status"], old["closed_on"], old["owner_change"]["role"]) == (
        "closed",
        "2026-09-02",
        "previous",
    )
    assert old["owner_change"]["other_slug"] == new["slug"]

    # The state's numbers for the old license.
    counts = {"type_a": 3, "type_b": 11, "allegations": 37, "upheld": 8, "not_proven": 25, "false": 4}
    assert old["record"]["citations"].items() >= (counts | {"published_reports": 2}).items()
    assert new["owner_change"]["other_citations"] == old["record"]["citations"]
    assert new["record"]["citations"]["type_a"] == 0
    # 100 - 3x2 - 11 - 8x3 - 5 for the fine, which counts although it can be appealed.
    assert new["score"]["quality"] == old["score"]["quality"] == new["card"]["quality"] == 54
    assert new["card"]["headline"] == "8 allegations upheld (old license)"
    assert {report["license"] for report in new["record"]["rcfe_reports"]} == {OLD}
    assert (new["care"]["nonambulatory"], new["card"]["flags"]["non_ambulatory"]) == (216, True)


def test_pages_wait_for_the_old_licenses_reports_and_a_closed_ones_detail(db):
    with db:
        # Until the detail is read, this could be a denied application.
        db.execute("UPDATE cdss_rcfe SET detail = NULL WHERE license = ?", (CLOSED,))
        db.execute("DELETE FROM cdss_report_lists WHERE license = ?", (OLD,))
    pages, result = build(db)
    assert pages.keys() == {SHORT}
    assert "3 wait" in result.message

    with db:  # The old license left the state's file, so we never will read its reports.
        db.execute("UPDATE cdss_rcfe SET removed_from_source_at = ? WHERE license = ?", (NOW, OLD))
    pages, _ = build(db)
    assert pages[OLD]["record"]["citations"]["published_reports"] is None
    assert pages[NEW]["owner_change"]["other_citations"]["published_reports"] is None


def test_closed_licenses_are_indexed_for_24_months(db):
    # Closed on 10 November 2026 and 19 April 2023.
    pages, _ = build(db)
    assert (pages[CLOSED]["robots"], pages[SHORT]["robots"]) == ("index", "noindex")
    assert build(db, date(2028, 11, 10))[0][CLOSED]["robots"] == "index"
    assert build(db, date(2028, 11, 11))[0][CLOSED]["robots"] == "noindex"
    assert pages[SHORT]["small_home"] and not pages[CLOSED]["small_home"]


@pytest.mark.parametrize(
    "change",
    [
        "UPDATE facilities SET status = 'pending' WHERE opened_on = '2026-07-24'",
        "UPDATE facilities SET status = 'closed', opened_on = NULL WHERE opened_on = '2026-07-24'",
        "UPDATE cdss_rcfe SET detail = json_set(detail, '$.FacilityDetail.STATUS', 'Application Denied')"
        f" WHERE license = '{NEW}'",
    ],
)
def test_applications_get_no_page(db, change):
    with db:
        db.execute(change)
    pages, _ = build(db)
    assert NEW not in pages
    assert pages[OLD]["owner_change"] is None  # no link to a missing page


def test_reports_show_the_states_words_and_only_ai_text_that_passed(db):
    complaint, fine = build(db)[0][OLD]["record"]["rcfe_reports"]
    assert (complaint["type"], complaint["fine_amount"]) == ("complaint", None)
    allegation, citation, appeal = complaint["items"]
    assert allegation["outcome"] == "upheld"
    assert allegation["plain"].endswith("The state found that this was true.")
    assert (citation["citation"], citation["plain"]) == ("type_b", None)
    assert "date of birth is incorrect" in citation["source_sentences"][-1]["text"]
    assert "Under Appeal" in appeal["source_sentences"][0]["text"]
    assert (fine["fine_amount"], fine["items"][0]["citation"]) == (600, "type_b")
    assert complaint["source_url"].endswith(f"/carefacilitysearch/FacDetail/{OLD}")  # never ...&inx=

    with db:
        (document,) = db.execute("SELECT id FROM source_documents WHERE source_key LIKE '%-fine'").fetchone()
        db.execute(
            "INSERT INTO summaries (id, document_id, text_sha256, prompt_version, model, status, created_at)"
            " VALUES (1, ?, 'sha', 'v1', 'm', 'passed', '')",
            (document,),
        )
        for n, (plain, check) in enumerate((("Good.", "passed"), ("Bad.", "failed"))):
            db.execute(
                'INSERT INTO summary_items (id, summary_id, ordinal, plain_text, "check")'
                " VALUES (?, 1, ?, ?, ?)",
                (n, n, plain, check),
            )
            db.execute(
                "INSERT INTO summary_quotes VALUES (?, 's8', 'The family has not received the records.')",
                (n,),
            )
    _, fine = build(db)[0][OLD]["record"]["rcfe_reports"]
    assert [(item["plain"], item["citation"]) for item in fine["items"]] == [
        ("Good.", "type_b"),
        (None, None),
    ]

    # The site keeps an item hidden by its report's id and its sentences, because new words give it a new id.
    with db:
        db.execute("UPDATE summary_items SET plain_text = 'Fine.' WHERE plain_text = 'Good.'")
    _, again = build(db)[0][OLD]["record"]["rcfe_reports"]
    old, new = fine["items"][0], again["items"][0]
    assert old["id"] != new["id"] and new["id"].startswith(f"{again['id']}-")
    assert (again["id"], new["source_sentences"]) == (fine["id"], old["source_sentences"])
    assert [s["text"] for s in new["source_sentences"]] == ["The family has not received the records."]


@pytest.mark.parametrize(
    ("text", "fined", "amount"),
    [
        # From real reports.
        (
            "A civil penalty of $100 a day is assessed.\nA total civil penalty of $2,800 is being assessed.",
            True,
            2800,
        ),
        ("An immediate civil penalty of $500 for a violation of the fire clearance was issued.", True, 500),
        (
            "Civil penalty will be issued today, 11/15/2024 with the amount of $250.00 for repeating it.",
            True,
            250,
        ),
        (
            "A civil penalty of $100 is being assessed.\nA civil penalty of $250 is being assessed.",
            True,
            None,
        ),
        ("Civil penalties assessed $250 X 2 for repeat violations in 12 month period", True, None),
        (
            "A violation shall result in an immediate assessment of civil penalties of $100 per day.",
            False,
            None,
        ),
        ("Failure to correct the deficiencies may result in a civil penalty of $100.", False, None),
        ("No civil penalty of $500 was assessed.", False, None),
        ("The family paid $9100 to secure a room.", False, None),
        # Made up: how fines work, then real ones with a "not" or "may" about something else.
        ("If not corrected, a civil penalty of $100 per day is assessed.", False, None),
        ("A civil penalty of $250 is assessed when a violation is repeated.", False, None),
        ("The Department has rescinded the civil penalty of $500 issued on 1/2/2024.", False, None),
        ("A waiver of the $500 civil penalty issued on 1/2/2024 was granted.", False, None),
        ("A waiver for your $500 civil penalty issued on 1/2/2024 was granted.", False, None),
        ("The civil penalty of $500 issued on 1/2/2024 is now $0, following the appeal.", False, None),
        ("A civil penalty of $500 was issued for going over the hospice waiver of 5 residents.", True, 500),
        ("A civil penalty of $500 is being assessed today as staff did not assess her.", True, 500),
        ("A civil penalty of $500 is being assessed today and may be reduced on appeal.", True, 500),
    ],
)
def test_a_fine_is_one_the_state_gave(text, fined, amount):
    report = rcfe.read_report("r", OLD, "2024-01-01", number_sentences(text), [], True)
    assert (report.fined, report.fine_amount) == (fined, amount)


def test_a_follow_up_visit_does_not_count_the_same_fine_again():
    texts = {
        "2026-02-05": "A total civil penalty of $1300 is being accessed today.",
        "2026-02-25": "A civil penalty in the amount of $1300 was assessed from 1/30/2026 through 2/5/2026.",
        "2026-08-01": "A civil penalty of $1300 was assessed.",  # months later, so a new one
    }
    reports = [
        rcfe.read_report(day, OLD, day, number_sentences(text), [], True) for day, text in texts.items()
    ]
    assert [report.date for report in rcfe.new_fines(reports)] == ["2026-02-05", "2026-08-01"]
    # The state took the first one off its list. The follow-up visit doesn't bring it back.
    reports[0] = replace(reports[0], listed=False)
    assert [report.date for report in rcfe.new_fines(reports)] == ["2026-08-01"]


def test_a_new_file_date_alone_does_not_republish_every_page_until_it_is_old(db):
    build(db)
    with db:
        db.execute(
            "UPDATE source_releases SET published_date = '2026-12-13', fetched_at = '2026-12-14T13:00:00Z'"
        )
    assert ", 0 of them new" in build(db, date(2026, 12, 14))[1].message
    assert ", 4 of them new" in build(db, date(2027, 1, 20))[1].message
