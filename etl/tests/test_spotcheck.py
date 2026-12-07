import json
import sqlite3

import pytest
from jsonschema import Draft7Validator

from fcc_etl import d1, workdb
from fcc_etl.jobs import spot_check
from fcc_etl.jobs.publish import DEFINITIONS

VALID = Draft7Validator({"$ref": "#/definitions/SpotCheckItem", "definitions": DEFINITIONS})


class Cloudflare:
    """Stands in for requests.Session: runs the SQL in SQLite with the real tables. Any other call fails,
    so a paid one would too."""

    def __init__(self, database):
        self.db = sqlite3.connect(":memory:", isolation_level=None)
        self.db.row_factory = sqlite3.Row
        for file in sorted((d1.ROOT / "migrations" / database).glob("*.sql")):
            self.db.executescript(file.read_text())

    def post(self, url, *, json, **_):
        assert url.startswith("https://api.cloudflare.com/client/v4/accounts/x/d1/")
        rows = [dict(row) for row in self.db.execute(json["sql"], json["params"])]
        answer = type("Answer", (), {"status_code": 200})()
        answer.json = lambda: {"success": True, "result": [{"results": rows}]}
        return answer


class Site:
    def __init__(self, path):
        self.work = workdb.connect(path)
        self.pages, self.app = Cloudflare("pages"), Cloudflare("app")

    def build(self, slug, items, published=True):
        report = {"source_url": "https://example.org/report", "items": items}
        page = {"facility_id": f"id-{slug}", "record": {"rcfe_reports": [report]}}
        with self.work:
            self.work.execute(
                "INSERT OR REPLACE INTO page_outputs VALUES ('facility', ?, ?, 'h', ?)",
                (slug, json.dumps(page), "h" if published else None),
            )

    def run(self, day="2026-12-07"):
        pages, app = (
            d1.D1(name, database_id="x", account_id="x", token="x", session=session)
            for name, session in (("PAGES", self.pages), ("APP", self.app))
        )
        result = spot_check.spot_check(self.work, pages, app, day)
        assert result.ok
        return result.message

    def rows(self, reason):
        rows = [json.loads(row["json"]) for row in self.pages.db.execute("SELECT * FROM spot_check_items")]
        for row in rows:
            VALID.validate(row)
        return [row for row in rows if row["reason"] == reason]


@pytest.fixture
def site(tmp_path):
    site = Site(tmp_path / "fcc.sqlite")
    yield site
    site.work.close()


def item(key, check="passed"):
    passed = check == "passed"
    sentence = {"id": "s1", "text": f"Sentence {key}."}
    return {
        "id": key,
        "check": check,
        "plain": f"Finding {key}." if passed else None,
        "quotes": [{"sentence_id": "s1", "text": sentence["text"]}] if passed else [],
        "source_sentences": [sentence],
    }


def test_draws_about_2_percent_of_what_is_live_and_each_item_once(site):
    site.build("oak-home", [item(f"i{n}") for n in range(5000)])
    site.build("not-live", [item(f"i{n}") for n in range(1000)], published=False)
    site.build("failed-home", [item(f"i{n}", "failed") for n in range(1000)])
    site.run()
    first = site.rows("sample")
    assert 70 <= len(first) <= 130
    assert {row["facility_slug"] for row in first} == {"oak-home"}
    assert first[0]["source_url"] == "https://example.org/report"

    site.run("2026-12-08")
    assert site.rows("sample") == first  # the same draw, and the first date stays

    site.build("not-live", [item(f"i{n}") for n in range(1000)])  # now it is published
    site.run("2026-12-09")
    new = [row for row in site.rows("sample") if row not in first]
    assert 5 <= len(new) <= 40
    assert {(row["facility_slug"], row["sample_date"]) for row in new} == {("not-live", "2026-12-09")}


def test_every_reported_item_is_included_without_copying_review_text(site, monkeypatch):
    monkeypatch.setattr(spot_check, "SHARE", 0)
    site.build("oak-home", [item("i1"), item("i2"), item("i3")])
    site.build("elm-home", [item("i1")])  # the same item id on another page
    site.app.db.execute(
        "INSERT INTO reviews (id, submission_id, facility_id, facility_slug, relationship, body, status)"
        " VALUES (7, 'a', 'id-oak-home', 'oak-home', 'other', 'PRIVATE WORDS', 'published')"
    )
    site.app.db.executemany(
        "INSERT INTO reports (facility_id, facility_slug, object_type, object_id, reporter, reason, details)"
        " VALUES (?, ?, ?, ?, ?, 'wrong', 'PRIVATE WORDS')",
        [
            ("id-oak-home", "oak-home", "ai_item", "i1", "user"),
            ("id-oak-home", "oak-home", "ai_item", "i1", "user"),
            ("id-oak-home", None, "ai_item", "i2", "facility"),
            ("id-oak-home", "oak-home", "review", "7", "facility"),
            ("id-oak-home", "oak-home", "ai_item", "gone", "user"),
        ],
    )
    assert "1 open reports are about items no longer" in site.run()
    rows = site.rows("reported")
    assert sorted((row["facility_slug"], row["kind"], row["item_id"]) for row in rows) == [
        ("oak-home", "review", "7"),
        ("oak-home", "summary", "i1"),
        ("oak-home", "summary", "i2"),
    ]
    assert "PRIVATE" not in json.dumps(rows)
