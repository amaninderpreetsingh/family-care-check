import json
from pathlib import Path

import pytest

from fcc_etl import verify, workdb
from fcc_etl.jobs import summarize

# The report from the 2026-12-05 model test, one sentence per line. People's names are changed.
REPORT = (Path(__file__).parent / "fixtures/verify/complaint_2023-02-17.txt").read_text().splitlines()


def text(key):
    return REPORT[int(key[1:]) - 1]


def numbered(report):
    return [{"id": f"s{number}", "text": text} for number, text in enumerate(report, 1)]


def failed(plain, cited, allegation=None, report=REPORT):
    """Names of the checks an item fails. `cited` holds sentence ids, or (id, quote) pairs."""
    quotes = [(key, report[int(key[1:]) - 1]) if isinstance(key, str) else key for key in cited]
    heading = allegation and report[int(allegation[1:]) - 1]
    document = verify.Document(numbered(report), "\n".join(report))
    return [name for name, ok in verify.check_item(document, plain, heading, quotes).items() if not ok]


def test_the_2026_12_05_misplaced_quote_fails_like_any_ai_text_about_an_allegation():
    plain = "The home did not follow the admission agreement."
    agreement, paragraph, picked_up = "s38", "s77", "s50"  # s50 is about two other allegations
    assert "placement" in failed(plain, [agreement, paragraph, picked_up], agreement)
    assert "placement" in failed(plain, [agreement, paragraph, picked_up])
    assert "placement" in failed(plain, [paragraph])  # even in the right place


def complaint(*findings):
    return [
        "ALLEGATION(S):",
        "- Staff hit a resident.",
        "Meals are cold",
        "INVESTIGATION FINDINGS:",
        *findings,
    ]


@pytest.mark.parametrize(
    ("findings", "outcome", "ending"),
    [
        (["Substantiated"], "substantiated", "The state found that this was true."),
        (["Unsubstantiated"], "unsubstantiated", "The state could not prove it."),
        (["Unfounded"], "unfounded", "The state found that this was not true."),
        (["The visit ended."], None, "Result not listed."),
        # The text and the form's result disagree, so neither is used.
        (
            ["The allegation about meals cannot be substantiated.", "Substantiated"],
            None,
            "Result not listed.",
        ),
    ],
)
def test_complaint_items_are_built_from_the_states_own_lines(findings, outcome, ending):
    items = verify.complaint_items(numbered(complaint(*findings)))
    assert [item["plain"] for item in items] == [
        f'Someone complained: "Staff hit a resident". {ending}',
        f'Someone complained: "Meals are cold". {ending}',
    ]
    assert {item["outcome"] for item in items} == {outcome}
    assert items[0]["quotes"][0] == {"sentence_id": "s2", "text": "- Staff hit a resident."}
    assert [quote["text"] for quote in items[0]["quotes"][1:]] == ([findings[-1]] if outcome else [])


def test_each_form_in_a_report_has_its_own_result():
    second = [
        "ALLEGATION(S):",
        "Staff were rude",
        "INVESTIGATION FINDINGS:",
        "This is unfounded.",
        "Unfounded",
    ]
    items = verify.complaint_items(numbered([*complaint("Substantiated"), *second]))
    assert [item["outcome"] for item in items] == ["substantiated", "substantiated", "unfounded"]
    real = verify.complaint_items(numbered(REPORT))
    assert [item["outcome"] for item in real] == ["unsubstantiated"] * 5


@pytest.mark.parametrize(
    ("plain", "cited", "check"),
    [
        ("The state found that food was not safe.", ["s8"], None),
        ("Food was not safe.", ["s8", "s10"], "placement"),  # two citations
        ("Food was not safe.", ["s5", "s8"], "placement"),  # a citation and the findings
        ("The complaint about food was true.", ["s8"], "outcome"),
        ("The state found that this did not happen.", ["s8"], "outcome"),
        ("The state found no problems.", ["s8"], "outcome"),
    ],
)
def test_in_a_complaint_report_ai_text_covers_one_citation_and_gives_no_verdict(plain, cited, check):
    pages = [
        "DEFICIENCY INFORMATION FOR THIS PAGE:",
        "Type A",
        "Food must be safe.",
        "Type B",
        "Post the menu.",
    ]
    report = complaint("The soup was cold.", *pages)
    assert failed(plain, cited, None, report) == ([check] if check else [])


def test_an_inspection_may_only_be_called_clean_if_the_report_says_so():
    clean = "No deficiencies were cited."
    assert failed("The state found no problems.", ["s1"], None, [clean]) == []
    assert failed("The state found no problems.", ["s1"], None, ["The kitchen was dirty."]) == ["outcome"]
    assert failed("The state found no problems.", ["s1"], None, [clean, "Type A"]) == ["outcome"]
    assert failed("The kitchen was dirty.", ["s1"], "s1", ["The kitchen was dirty."]) == ["placement"]


@pytest.mark.parametrize(
    "quote",
    [
        "Staff allegedly left the kitchen dirty.",
        "Complaint: the kitchen was dirty.",
        "The Reporting Party said the kitchen was dirty.",
    ],
)
def test_ai_text_never_rests_on_a_sentence_about_a_complaint(quote):
    assert failed("The kitchen was dirty.", ["s1"], None, [quote]) == ["placement"]


def test_the_prompt_asks_for_no_allegation_items():
    prompt = summarize.PROMPT.read_text()
    assert "each allegation" not in prompt and "Someone complained" not in prompt
    assert "`allegation_id`: always null." in prompt


@pytest.mark.parametrize(
    ("cited", "check"),
    [
        ([], "cited"),
        ([("s999", "The home called.")], "cited"),
        ([("s50", text("s50").replace("10/20/22", "10/21/22"))], "verbatim"),
    ],
)
def test_uncited_missing_and_altered_quotes_fail(cited, check):
    assert check in failed("A family member took a resident home.", cited)


@pytest.mark.parametrize(
    ("plain", "source", "ok"),
    [
        ("It happened on October 19, 2022, at 8 AM.", "On 10/19/22 at 8:00 a.m. R1 fell.", True),
        ("It happened on October 20.", "On 10/19/22 R1 fell 20 times.", False),
        ("It happened in May 2023.", "On 5/2/2024 R1 fell.", False),
        ("Medicine came at 8:00 PM.", "Medicine came at 8:00 AM.", False),
        ("The fine was $1,500.", "A penalty of $1500 is assessed.", True),
        ("The fine was $500.", "500 pages were read. A penalty of $1,500 is assessed.", False),
        ("A resident fell five times in two weeks.", "R1 had 5 falls within two weeks.", True),
        ("One resident fell.", "Resident 1 (R1) and Resident #1 fell.", False),
        ("It was the second fall. 40% knew.", "It was the 2nd fall. 40 percent of staff knew.", True),
        ("Staff were short from May to June.", "From 3/1/22 to 6/30/22 staff were short.", False),
        ("It was the fifteenth fall.", "It was the 3rd fall.", False),
        ("A resident fell once.", "R1 fell 3 times.", False),
        ("The fine was $2,500.", "The fine is two thousand five hundred dollars.", True),
        ("The fine was $500.", "The fine is two thousand five hundred dollars.", False),
        ("The home broke rule 9099C.", "See form 9098C.", False),
    ],
)
def test_numbers_dates_and_money_must_be_in_the_cited_sentences(plain, source, ok):
    assert ("numbers" not in failed(plain, ["s1"], report=[source])) is ok


@pytest.mark.parametrize(
    ("plain", "check"),
    [
        ("The state met with Alex at the home.", "no_names"),
        ("Alex said the home called the family.", "no_names"),
        ("ALEX said the home called the family.", "no_names"),
        ("The home did not help R1.", "no_names"),
        ("The home did not help a resident with diabetes.", "no_diagnoses"),
        ("The home gave no dementia care training during a COVID-19 outbreak in California.", None),
    ],
)
def test_names_and_diagnoses_fail(plain, check):
    assert [name for name in failed(plain, ["s43"]) if name.startswith("no_")] == ([check] if check else [])


LEFT = "On 10/20/22, R1 left the home alone."


@pytest.fixture
def db(tmp_path):
    db = workdb.connect(tmp_path / "fcc.sqlite")
    with db:
        db.execute(
            "INSERT INTO source_documents (id, kind, source_key, source_url, fetched_at, text_sha256,"
            " text_body, sentences) VALUES (1, 'cdss_report', 'A', 'https://x', '2026-12-01', 'sha', ?, ?)",
            (LEFT, json.dumps([{"id": "s1", "text": LEFT}])),
        )
    yield db
    db.close()


def add(db, prompt, items, bottom_line="The state could not prove it.", status="pending", checks=None):
    with db:
        summary = db.execute(
            "INSERT INTO summaries (document_id, text_sha256, prompt_version, model, bottom_line, status,"
            " checks, created_at) VALUES (1, 'sha', ?, 'm', ?, ?, ?, '2026-12-01')",
            (prompt, bottom_line, status, checks),
        ).lastrowid
        for ordinal, plain in enumerate(items, 1):
            item = db.execute(
                "INSERT INTO summary_items (summary_id, ordinal, plain_text) VALUES (?, ?, ?)",
                (summary, ordinal, plain),
            ).lastrowid
            db.execute("INSERT INTO summary_quotes VALUES (?, 's1', ?)", (item, LEFT))


GOOD = "A resident left the home alone on 10/20/22."
BAD = GOOD.replace("20/22", "21/22")


def test_only_passed_items_are_publishable_and_a_pass_retires_the_old_summary(db):
    def statuses():
        return [row["status"] for row in db.execute("SELECT status FROM summaries ORDER BY id")]

    no_answer = '[{"name": "model_answer", "passed": false, "tries": 1}]'
    add(db, "v0", [], None, "failed", no_answer)  # the summary job's own, left alone
    add(db, "v1", [GOOD])
    verify.verify_pending(db)
    assert statuses() == ["failed", "passed"]
    assert db.execute("SELECT checks FROM summaries WHERE id = 1").fetchone()[0] == no_answer

    add(db, "v2", [BAD])
    verify.verify_pending(db)
    assert statuses() == ["failed", "passed", "failed"]  # the live summary stays

    add(db, "v3", [GOOD, BAD])
    verify.verify_pending(db)
    assert statuses() == ["failed", "superseded", "failed", "passed"]
    checks = db.execute('SELECT "check" FROM summary_items WHERE summary_id = 4 ORDER BY ordinal')
    assert [row["check"] for row in checks] == ["passed", "failed"]


@pytest.mark.parametrize(
    ("items", "bottom_line", "kept"),
    [
        ([GOOD], GOOD, True),
        ([GOOD], BAD, False),
        ([GOOD, BAD], GOOD, False),  # it may rest on the failed item
        ([GOOD], "The complaint was true.", False),
    ],
)
def test_a_bottom_line_that_fails_is_removed(db, items, bottom_line, kept):
    add(db, "v1", items, bottom_line)
    verify.verify_pending(db)
    row = db.execute("SELECT status, bottom_line FROM summaries").fetchone()
    assert tuple(row) == ("passed", bottom_line if kept else None)
