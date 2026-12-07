"""C89. The model is faked: these tests are about what we do with its answers."""

import base64
import io
import json
import sqlite3
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

from fcc_etl import d1
from fcc_etl.jobs import bill_extract, review_summary
from fcc_etl.llm.ollama import LLMFailed

NOW = datetime(2026, 12, 7, 20, 0, tzinfo=UTC)
EARLIER = "2026-12-01T00:00:00.000Z"
SLUG = "sunrise-villa-fresno-ca"
KIND = "The nurses were kind."
SLOW = "Nobody came at night."
COLD = "The food was cold."


class Cloudflare:
    """Stands in for requests.Session: runs the SQL in SQLite, with the real APP tables."""

    def __init__(self):
        self.db = sqlite3.connect(":memory:", isolation_level=None)
        self.db.row_factory = sqlite3.Row
        for file in sorted((d1.ROOT / "migrations" / "app").glob("*.sql")):
            self.db.executescript(file.read_text())
        self.queries = []

    def post(self, url, *, json, **_):
        self.queries.append(json["sql"])
        rows = [dict(row) for row in self.db.execute(json["sql"], json["params"])]
        body = {"success": True, "result": [{"results": rows}]}
        return SimpleNamespace(status_code=200, json=lambda: body)

    def add(self, table, **values):
        row = {"submission_id": f"s{self.db.total_changes}", "facility_id": "f1", "facility_slug": SLUG}
        row |= {"verified_at": EARLIER, "published_at": EARLIER, "status": "published"} | values
        sql = f"INSERT INTO {table} ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})"
        return self.db.execute(sql, list(row.values())).lastrowid

    def review(self, body, **values):
        return self.add("reviews", relationship="family_friend", body=body, **values)


class Model:
    """Answers with `answer(user message)`. An exception is raised."""

    model = "fake"

    def __init__(self, answer):
        self.answer, self.asked = answer, []

    def chat(self, messages, schema):
        if "names" in schema["properties"]:  # review_checks' test text
            return dict.fromkeys(schema["required"], False)
        self.asked.append(messages[-1])
        answer = self.answer(messages[-1])
        if isinstance(answer, Exception):
            raise answer
        return answer


def picks(**topics):
    """A model that files sentences by their text: picks(staff=([good], [bad]))."""

    def answer(message):
        ids = {}
        for line in message["content"].splitlines():
            key, text = line.split("] ", 1)
            ids.setdefault(text, []).append(key.strip("["))
        return {
            topic: {
                side: [key for text in topics.get(topic, ([], []))[i] for key in ids.get(text, [])]
                for i, side in enumerate(("good", "bad"))
            }
            for topic in review_summary.TOPICS
        }

    return Model(answer)


@pytest.fixture
def app():
    return Cloudflare()


def database(app):
    return d1.D1("APP", database_id="x", account_id="x", token="x", session=app)


def summarize(app, model):
    purged = []
    result = review_summary.summarize(database(app), model, purge=purged.extend, now=NOW)
    rows = [dict(row) for row in app.db.execute("SELECT * FROM review_summaries")]
    return result, rows, purged


def test_three_visible_reviews_get_a_summary_made_of_their_own_words(app):
    model = picks(staff=([KIND], [SLOW]), food=([], [COLD]))
    app.review(f"{KIND} {COLD}")
    second = app.review(f"{SLOW} {COLD}")
    app.review("Secret one.", show_after="2026-12-08")
    app.review("Secret two.", status="held_checks")
    hidden = app.review("Secret three.")
    app.db.execute(
        "INSERT INTO suppressions (facility_id, object_type, object_id, reason)"
        " VALUES ('f1', 'review', ?, 'names')",
        [str(hidden)],
    )
    assert summarize(app, model)[1:] == ([], []) and model.asked == []

    third = app.review("It was fine.")
    result, [row], purged = summarize(app, model)

    assert result.ok and purged == [f"/facility/{SLUG}"]
    assert json.loads(row["summary_json"]) == {
        "text": f"Staff (in 2 of 3 reviews): “{KIND}” “{SLOW}” Food (in 2 of 3 reviews): “{COLD}”",
        "review_ids": [1, second, third],
        "version": review_summary.VERSION,
    }
    assert (row["review_count"], row["generated_at"]) == (3, "2026-12-07T20:00:00.000Z")
    assert "Secret" not in str(model.asked)
    assert not [sql for sql in app.queries if "email" in sql or "*" in sql]

    summarize(app, model)
    assert len(model.asked) == 1  # nothing changed


def test_a_quote_that_fails_a_check_is_never_used(app):
    named, ill, phone = "The aide Precious hit him.", "He has Parkinson's.", "Call 650-555-0142 now."
    app.review(f"{named} {SLOW}")
    app.review(f"{ill}\n{KIND}")
    app.review(phone)
    _, [row], _ = summarize(app, picks(staff=([KIND], [named, phone, SLOW]), care=([], [ill])))
    assert json.loads(row["summary_json"])["text"] == (
        f"Staff (in 3 of 3 reviews): “{KIND}” “{SLOW}” Care (in 1 of 3 reviews): see the reviews."
    )


def test_no_summary_rather_than_one_without_the_criticism(app):
    named = "The aide Precious hit him."
    model = picks(staff=([KIND], []), safety=([], [named]))
    for body in (KIND, "It was fine.", "It was close."):
        app.review(body)
    assert len(summarize(app, model)[1]) == 1
    app.review(named)
    result, rows, purged = summarize(app, model)
    assert result.ok and rows == [] and purged == [f"/facility/{SLUG}"]


def test_a_summary_goes_when_one_of_its_reviews_does_even_if_the_model_is_down(app):
    for body in (KIND, SLOW, COLD, "It was fine."):
        app.review(body)
    summarize(app, picks(staff=([KIND], [SLOW])))
    app.db.execute("UPDATE reviews SET status = 'removed', removal_reason = 'author_request' WHERE id = 2")
    app.review("A new one.")
    result, rows, purged = summarize(app, Model(lambda _: LLMFailed("no answer")))
    assert rows == [] and purged == [f"/facility/{SLUG}"]


# Bills --------------------------------------------------------------------------------

BILL = {
    "facility": "same",
    "bill_month": "2026-11",
    "items": [
        {"kind": "base_rate", "dollars": 6250},
        {"kind": "supplies", "dollars": 118.4},
        {"kind": "payment_or_credit", "dollars": 1000},
    ],
    "total_due": 5368.4,
}


class R2:
    def __init__(self, **photos):
        self.photos = photos

    def get_object(self, Bucket, Key):
        return {"Body": io.BytesIO(self.photos[Key])}


def read_bills(app, model, **photos):
    for key in photos:
        app.add("price_reports", bill_r2_key=key)
    result = bill_extract.extract(database(app), R2(**photos), model, bucket="fcc-private-local", now=NOW)
    rows = app.db.execute("SELECT bill_verified, extraction_json FROM price_reports ORDER BY id").fetchall()
    return result, [(row[0], row[1] and json.loads(row[1])) for row in rows]


def test_a_bill_is_read_into_line_items_and_left_for_the_moderator_to_verify(app):
    app.add("price_reports", bill_r2_key="unconfirmed", verified_at=None, status="pending")
    model = Model(lambda _: BILL)
    result, [unconfirmed, (verified, saved)] = read_bills(app, model, good=b"jpeg")

    assert result.ok and unconfirmed == (0, None)
    assert verified == 0
    assert saved == {
        "read": True,
        "facility": "same",
        "bill_month": "2026-11",
        "items": [
            {"kind": "base_rate", "cents": 625_000},
            {"kind": "supplies", "cents": 11_840},
            {"kind": "payment_or_credit", "cents": -100_000},
        ],
        "total_cents": 536_840,
        "adds_up": True,
        "model": "fake",
        "at": "2026-12-07T20:00:00.000Z",
    }
    assert model.asked[0]["images"] == [base64.b64encode(b"jpeg").decode()]
    # A bill names the resident, so the answer has no field for free text.
    item = bill_extract.ANSWER["properties"]["items"]["items"]["properties"]
    assert "enum" in item["kind"] and item["dollars"]["type"] == "number"


def test_an_unreadable_photo_goes_to_the_moderator_and_the_daily_cap_holds(app):
    app.db.execute("UPDATE config SET value_json = '3' WHERE key = 'cap.bills'")
    bad = base64.b64encode(b"bad").decode()
    party = base64.b64encode(b"not a bill").decode()
    answers = {bad: LLMFailed("no answer"), party: BILL | {"items": [], "total_due": None}}
    model = Model(lambda message: answers.get(message["images"][0], BILL))
    result, rows = read_bills(app, model, a=b"bad", b=b"not a bill", c=b"good")
    assert result.ok and [saved["read"] for _, saved in rows] == [False, False, True]
    result, rows = read_bills(app, model, d=b"good")
    assert result.ok and rows[-1] == (0, None)
    assert app.db.execute("SELECT count FROM budget_counters WHERE feature = 'bills'").fetchone()[0] == 3


def test_both_jobs_stop_after_three_failures_in_a_row_and_lose_nothing(app):
    """The model fails on every real input but still answers an easy question."""
    broken = Model(lambda _: LLMFailed("no answer"))
    result, rows = read_bills(app, broken, a=b"1", b=b"2", c=b"3", d=b"4")
    assert not result.ok and len(broken.asked) == 3
    assert [saved for _, saved in rows] == [None] * 4  # tried again next time

    for facility in "abcd":
        for body in (KIND, SLOW, COLD):
            app.review(body, facility_id=facility)
    summarize(app, picks(staff=([KIND], [SLOW])))
    for facility in "abcd":
        app.review("A new one.", facility_id=facility)
    broken.asked.clear()
    result, rows, _ = summarize(app, broken)
    assert not result.ok and len(broken.asked) == 3 and len(rows) == 4
