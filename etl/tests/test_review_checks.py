"""C88. The model is faked: these tests are about what each answer does to a review."""

import json
import sqlite3

import pytest

from fcc_etl import d1
from fcc_etl.jobs import review_checks
from fcc_etl.llm.ollama import LLMFailed, LLMUnavailable
from fcc_etl.moderation import rules

SLUG = "janies-home-foster-city-ca"
HARSH = (
    "Worst place I have ever seen. Mom fell twice and nobody called us for two days. The nurses lied, the "
    "dementia unit smelled like urine, and the director hung up on me. She lost 20 pounds in 3 months. "
    "They let residents with Alzheimer's wander into the street. Avoid Janie's Home. "
    "I will never forgive them!"
)


class Answer:
    status_code = 200

    def __init__(self, body):
        self.json = lambda: body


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
        return Answer({"success": True, "result": [{"results": rows}]})


class Model:
    """Finds nothing wrong, except in a text that has one of the `flags`. An exception there is raised."""

    model = "fake"

    def __init__(self, **flags):
        self.flags, self.seen = flags, []

    def chat(self, messages, schema):
        text = messages[-1]["content"]
        self.seen.append(text)
        answer = dict.fromkeys(schema["required"], False)
        for marker, flag in self.flags.items():
            if marker in text:
                if isinstance(flag, Exception):
                    raise flag
                answer[flag] = True
        return answer


@pytest.fixture
def app():
    return Cloudflare()


def add(app, table="reviews", **values):
    row = {"status": "awaiting_checks"}
    if table != "facility_replies":
        row |= {"submission_id": f"s{app.db.total_changes}", "facility_id": "f1", "facility_slug": SLUG}
        row |= {"verified_at": "2026-12-01T00:00:00.000Z"}
    if table == "reviews":
        row |= {"relationship": "family_friend", "body": HARSH}
    row |= values
    sql = f"INSERT INTO {table} ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})"
    return app.db.execute(sql, list(row.values())).lastrowid


def check(app, model=None):
    db = d1.D1("APP", database_id="x", account_id="x", token="x", session=app)
    purged = []
    result = review_checks.check_waiting(db, model or Model(), purge=purged.extend)
    return result, purged


def status(app, table="reviews"):
    return [row["status"] for row in app.db.execute(f"SELECT status FROM {table} ORDER BY id")]


def test_a_harsh_clean_review_is_published_logged_and_purged(app):
    review = add(app, display_name="Maria", tip="Visit at night.")
    add(app, "facility_replies", review_id=review, body="We are sorry. We have hired more night staff.")
    add(app, status="pending", verified_at=None)
    add(app, verified_at=None)
    add(app, status="held_spike")

    result, purged = check(app)

    assert result.ok
    assert status(app) == ["published", "pending", "awaiting_checks", "held_spike"]
    assert status(app, "facility_replies") == ["published"]
    assert app.db.execute("SELECT published_at FROM reviews").fetchone()[0].endswith("Z")
    assert purged == [f"/facility/{SLUG}"]
    log = app.db.execute("SELECT actor, object_type, object_id, action FROM moderation_log ORDER BY id")
    assert [tuple(row) for row in log] == [
        ("review_checks", "review", "1", "published"),
        ("review_checks", "facility_reply", "1", "published"),
    ]
    assert not [sql for sql in app.queries if "email" in sql or "*" in sql]


@pytest.mark.parametrize(
    ("reason", "texts"),
    {
        "profanity": [
            "This is bullshit.",
            "What a sh*thole, f**k them",
            "F.U.C.K this place",
            "@sshole staff",
        ],
        "personal_info": [
            "Call me at (650) 555-0142.",
            "six five zero, five five five, zero one four two",
            "Write to jo.lee@example.org",
            "jolee at gmail dot com",
            "The owner lives at 1420 Oak Grove Ave.",
            "come to 1420 oak grove avenue",
        ],
        "names": [
            "The aide maria was rude.",
            "Ask for Nurse Grace.",
            "Dr. Xu never came.",
            "We asked for dr patel.",
            "DR. PATEL NEVER CAME.",
            "DR. MUÑOZ NEVER CAME.",
            "Ask for Dr. Reed.",
            "Tracy hit him.",
            "I told guadalupe twice.",
            "An aide named Precious hit him.",
            "Maria’s attitude is awful.",
            "My mother Rose was ignored.",
        ],
        "health_details": [
            "My dad has Parkinson's.",
            "My mother is a dementia patient.",
            "Other residents knew she had cancer.",
            "My mother is a cancer patient.",
            "He has AIDS.",
            "He has aids and they told everyone.",
            "My uncle was diagnosed with aids.",
            "They forgot his insulin.",
        ],
        "spam_ads": ["Try www.better-homes.example", "Use promo code CARE10", "See bestcare.com"],
    }.items(),
)
def test_each_rule_catches_its_own(reason, texts):
    assert [text for text in texts if reason not in rules.check(text, SLUG)] == []


def test_ordinary_complaints_break_no_rule():
    texts = [
        HARSH,
        "THE NURSE NEVER CAME. WE PAID $12,000 A MONTH IN 2023-2024.",
        "It is a 20 minute drive. 2 nurses for 40 people on the way out. Cockroaches in the kitchen.",
        "The doctor I spoke to was no help. The nurse Monday night was worse. Call lights rang 45 minutes.",
        "We moved him from Santa Rosa to Loma Linda. Scabies, bedsores and a broken hip. Damn them to hell.",
        "After what they did to my mom I've lost all trust. I asked for the dr. They never text me back.",
        "They lost her hearing aids. THEY LOST HER HEARING AIDS.",
        "Her aids were rude. She had aids who ignored her. He has hearing aids. They had aids but no nurses.",
        "The dr ignored her. HER DR. REFUSED TO COME. They missed two dr appointments and the dr. visits.",
        "Her primary dr ignored us. No nurse or dr checked on her. THE HOUSE DR IGNORED US. Mom's dr lied.",
        "Dr. refused to come. We begged them to call dr multiple times. We saw a new dr yesterday.",
        "Dr. didn't come. DR. WASN'T THERE. Dr won’t call back.",
        "The Tracy location is filthy.",
        "We moved her to a home in Tracy. The one near Guadalupe was worse. Tracy, CA has better places.",
        "It is crystal clear: residents are at the mercy of the night shift.",
        "The state must act now. They neglected her.Care was terrible. I came @ noon. No one was there.",
        "They never call us. Will they ever? In May the bill went up. I hope the state looks at it.",
    ]
    assert [(text, found) for text in texts if (found := rules.check(text, SLUG))] == []


def test_any_failed_check_holds_the_review_and_the_log_keeps_none_of_its_words(app):
    add(app, body="The aide Maria hit my father.")
    add(app, body="Screened: I know where you live.")
    add(app, display_name="call 650-555-0142")
    add(app, "price_reports", submission_id="both", rate_cents=650_000, rate_period="month")
    add(app, submission_id="both", body="Use promo code CARE10")

    result, purged = check(app, Model(Screened="threats_hate"))

    assert result.ok and purged == []
    assert status(app) == ["held_checks"] * 4
    assert status(app, "price_reports") == ["held_checks"]
    log = [dict(row) for row in app.db.execute("SELECT * FROM moderation_log ORDER BY id")]
    reasons = ["names", "threats_hate", "personal_info", "spam_ads", "review_not_published"]
    assert [row["reason"] for row in log] == reasons
    assert "Maria" not in str(log) and "where you" not in str(log)
    checks = json.loads(app.db.execute("SELECT checks_json FROM reviews WHERE id = 2").fetchone()[0])
    assert (checks["rules"], checks["screen"]) == ([], ["threats_hate"])


def test_price_limits_and_private_words_come_from_config(app):
    settings = {
        "price_dollars": {"day": [50, 3000], "month": [500, 9000]},
        "extra_words": {"ads": ["acme homes"]},
    }
    sql = "INSERT INTO config (key, value_json, note) VALUES ('review_checks', ?, '')"
    app.db.execute(sql, [json.dumps(settings)])
    add(app, "price_reports", rate_cents=650_000, rate_period="month")
    add(app, "price_reports", rate_cents=950_000, rate_period="month")
    add(app, body="Go to Acme Homes instead.")
    check(app)
    assert status(app, "price_reports") == ["published", "held_checks"]
    assert status(app) == ["held_checks"]


def test_nothing_is_published_or_held_while_the_model_is_down(app):
    add(app, "facility_replies", review_id=add(app), body="Nurse Grace did nothing wrong.")
    result, purged = check(app, Model(Worst=LLMUnavailable("down")))
    assert not result.ok and purged == []
    assert status(app) == ["awaiting_checks"]
    assert status(app, "facility_replies") == ["held_checks"]  # the rules still work

    # A hung server looks like three unreadable reviews. The fourth question is our own test text.
    for _ in range(4):
        add(app)
    hung = Model(**{"": LLMFailed("no answer")})
    result, _ = check(app, hung)
    assert not result.ok
    assert status(app) == ["awaiting_checks"] * 5
    assert len(hung.seen) == 4


def test_a_review_the_model_cannot_read_goes_to_the_owner(app):
    add(app, body="Unreadable")
    add(app)
    result, _ = check(app, Model(Unreadable=LLMFailed("no answer")))
    assert result.ok
    assert status(app) == ["held_checks", "published"]


def test_a_review_removed_during_the_check_stays_removed(app):
    add(app)

    class Slow(Model):
        def chat(self, messages, schema):
            app.db.execute("UPDATE reviews SET status = 'removed', removal_reason = 'author_request'")
            return super().chat(messages, schema)

    _, purged = check(app, Slow())
    assert status(app) == ["removed"] and purged == []
    assert app.db.execute("SELECT count(*) FROM moderation_log").fetchone()[0] == 0
