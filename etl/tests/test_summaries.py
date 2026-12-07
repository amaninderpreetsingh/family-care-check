"""Replays an answer recorded from Ollama 0.40.3 (a GGUF model). Nothing here uses the network."""

import json

import pytest
import requests

from fcc_etl import workdb
from fcc_etl.jobs import JobContext, summarize

REPORT = [
    "ALLEGATION(S):",
    "Facility staff abandoned resident",
    "Facility staff did not follow admission agreement",
    "Staff did not give resident medication on time",
    "INVESTIGATION FINDINGS:",
    "Regarding the allegation that facility staff abandoned resident, R1 tested positive for COVID-19 on"
    " 10/19/22 and the facility called R1's responsible party to have R1 picked up.",
    "On 10/20/22, R1's responsible party picked R1 up from the facility to isolate at home.",
    "There is not a preponderance of evidence to prove the alleged violation did or did not occur,"
    " therefore this allegation is unsubstantiated.",
    "Regarding the allegation that facility staff did not follow admission agreement, the fees charged"
    " match the signed agreement.",
    "This allegation is unfounded.",
    "Regarding the allegation that staff did not give resident medication on time, records show R2's"
    " 8:00 AM medication was given at 11:30 AM on 3 days.",
    "This allegation is substantiated.",
    "A civil penalty of $500 is assessed.",
    "Exit interview conducted and a copy of this report was provided.",
]

RECORDED = """{
  "bottom_line": "The state found that a resident did not receive medication on time and fined the home $500.",
  "items": [
    {
      "allegation_id": "s2",
      "harm_level": "none",
      "plain_text": "Someone complained that staff abandoned a resident. The state could not prove this happened.",
      "sentence_ids": ["s2", "s6", "s7", "s8"],
      "topic": "abuse_neglect"
    },
    {
      "allegation_id": "s3",
      "harm_level": "none",
      "plain_text": "Someone complained that the home did not follow the admission agreement. The state found this was not true.",
      "sentence_ids": ["s3", "s9", "s10"],
      "topic": "money_contracts"
    },
    {
      "allegation_id": "s4",
      "harm_level": "risk",
      "plain_text": "The state found that a resident did not get medication on time. Records show 8:00 AM medication was given at 11:30 AM on 3 days. The home was fined $500.",
      "sentence_ids": ["s4", "s11", "s12", "s13"],
      "topic": "medicine"
    }
  ]
}"""  # noqa: E501


class Server:
    """Stands in for Ollama's HTTP API. `bad` holds report texts it can't answer."""

    def __init__(self):
        self.answer, self.status, self.bad, self.asked = RECORDED, 200, set(), []
        self.hangs = False

    def post(self, session, url, json, timeout):
        assert url == "http://127.0.0.1:11434/api/chat"
        report = json["messages"][1]["content"]
        self.asked.append(report)
        if self.hangs:
            raise requests.ReadTimeout
        response = requests.Response()
        response.status_code = 400 if any(text in report for text in self.bad) else self.status
        response.json = lambda: {"message": {"content": self.answer}, "done_reason": "stop"}
        return response


@pytest.fixture
def server(tmp_path, monkeypatch):
    server = Server()
    monkeypatch.setenv("FCC_WORKDB_PATH", str(tmp_path / "fcc.sqlite"))
    monkeypatch.setattr("fcc_etl.config.get", lambda name, default="": default)
    monkeypatch.setattr(requests.Session, "post", lambda *args, **kwargs: server.post(*args, **kwargs))
    return server


@pytest.fixture
def db(server):
    db = workdb.connect()
    yield db
    db.close()


def run(*args):
    return summarize.run(JobContext("summarize", list(args)))


def add(db, key, sentences=REPORT, sha="sha-1", fetched="2026-12-01", reported="2026-11-01"):
    numbered = [{"id": f"s{number}", "text": text} for number, text in enumerate(sentences, 1)]
    with db:
        return db.execute(
            "INSERT INTO source_documents (kind, source_key, source_url, report_date, fetched_at,"
            " text_sha256, text_body, sentences) VALUES ('cdss_report', ?, 'https://x', ?, ?, ?, ?, ?)",
            (key, reported, fetched, sha, "\n".join(sentences), json.dumps(numbered)),
        ).lastrowid


def statuses(db):
    return [tuple(row) for row in db.execute("SELECT document_id, status FROM summaries ORDER BY id")]


def test_items_cite_sentences_and_quotes_are_copied_from_our_text(server, db):
    document = add(db, "A")
    assert run().ok
    assert server.asked[0].splitlines()[12] == "[s13] A civil penalty of $500 is assessed."
    assert statuses(db) == [(document, "pending")]  # nothing is publishable before verification
    items = db.execute(
        'SELECT id, allegation, plain_text, "check" FROM summary_items ORDER BY ordinal'
    ).fetchall()
    assert [item["allegation"] for item in items] == REPORT[1:4]
    assert {item["check"] for item in items} == {"pending"}
    assert items[2]["plain_text"].endswith("The home was fined $500.")
    quotes = db.execute(
        "SELECT sentence_id, quote_text FROM summary_quotes WHERE summary_item_id = ? ORDER BY rowid",
        (items[2]["id"],),
    )
    assert [tuple(quote) for quote in quotes] == [
        ("s4", REPORT[3]),
        ("s11", REPORT[10]),
        ("s12", REPORT[11]),
        ("s13", REPORT[12]),
    ]


def test_reruns_only_for_a_changed_report_or_a_new_prompt(server, db, monkeypatch):
    old = add(db, "A")
    run()
    run()
    assert len(server.asked) == 1

    new = add(db, "A", [*REPORT, "Amended report."], sha="sha-2", fetched="2026-12-08")
    run()
    assert len(server.asked) == 2
    assert "Amended report." in server.asked[1]

    monkeypatch.setattr(summarize, "PROMPT_VERSION", "summary_v2")
    run()
    run()
    assert len(server.asked) == 3  # the replaced version is not summarized again
    assert statuses(db) == [(old, "pending"), (new, "superseded"), (new, "pending")]


def test_an_answer_citing_a_sentence_that_does_not_exist_is_not_kept(server, db):
    add(db, "A")
    server.answer = RECORDED.replace('"s13"', '"s99"')
    run()
    assert [status for _, status in statuses(db)] == ["failed"]
    assert db.execute("SELECT count(*) FROM summary_items").fetchone()[0] == 0


def test_bad_reports_never_block_the_rest_and_are_dropped_after_3_runs(server, db):
    server.bad = {"Too long"}
    for number in range(3):
        add(db, f"bad-{number}", ["Too long"], reported="2026-12-01")  # newest, so they come first
    good = add(db, "good")
    assert not run().ok  # 3 failures in a row can also mean that Ollama hangs
    assert (good, "pending") not in statuses(db)
    run()
    assert (good, "pending") in statuses(db)
    run()
    asked = len(server.asked)
    assert run().ok
    assert len(server.asked) == asked


def test_stops_at_once_when_ollama_is_down_and_the_report_is_tried_again(server, db):
    add(db, "A")
    add(db, "B")
    server.status = 501
    assert not run().ok
    assert len(server.asked) == 2  # one report, and the client's own retry
    assert statuses(db) == []
    server.status = 200
    assert run("--limit", "1").ok
    assert len(statuses(db)) == 1


def test_a_passed_summary_stays_until_a_new_one_passes(server, db, monkeypatch):
    document = add(db, "A")
    run()
    with db:
        db.execute("UPDATE summaries SET status = 'passed'")  # as the verification job does
    monkeypatch.setattr(summarize, "PROMPT_VERSION", "summary_v2")
    run()
    assert statuses(db) == [(document, "passed"), (document, "pending")]


def test_timeouts_never_use_up_a_reports_tries(server, db):
    document = add(db, "A")
    server.hangs = True
    for _ in range(4):
        run()
    server.hangs = False
    assert run().ok
    assert statuses(db) == [(document, "pending")]
