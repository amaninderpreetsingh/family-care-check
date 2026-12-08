import copy
import gzip
import hashlib
import json
import sqlite3
import subprocess

import pytest

from fcc_etl import d1, workdb
from fcc_etl.jobs import JobContext, publish

ONE = {"source_id": "cms", "as_of": "2026-11-01"}
MANY = {"source_ids": ["cms"], "as_of": "2026-11-01"}
NOW = "2026-12-03T00:00:00Z"
URL = "https://example.org"
CMS = {"id": "cms", "name": "Medicare", "url": URL, "as_of": "2026-11-01", "agency_date": None}
CMS |= {"fetched_at": NOW, "expected_days": 45}
WHERE = {"county": "San Mateo", "lat": 37.4, "lng": -122.2}


def facility(slug="oak-home-ca", name="Oak’s Home", **changes):
    same = {"slug": slug, "name": name, "kind": "snf", "scope": "ca_full", "capacity": 38, "type_line": "x"}
    flags = dict.fromkeys(["memory", "hospice", "non_ambulatory", "medicare", "medicaid", "alw"])
    card = same | WHERE | {"city": "Redwood City", "zip": "94062", "quality": None, "stars": 5}
    card |= {"headline": "No harm found", "headline_kind": "good", "flags": flags}
    page = same | {
        "v": 1,
        "facility_id": slug,
        "state": "ca",
        "status": "open",
        "robots": "index",
        "data_changed_at": NOW,
        "address": WHERE | {"street": "1 Oak St", "city": "Redwood City", "zip": "94062"},
        "phone": None,
        "small_home": False,
        "identity": ONE,
        "ids": dict.fromkeys(["ccn", "facid", "hcai", "cdss_license", "google_place_id"]),
        "certs": {"medicare": True, "medicaid": True, "alw": None, **ONE},
        "card": card,
        "score": {"status": "not_scored", "quality": None, "reasons": [], **MANY},
        "bottom_line": {"text": "A small home.", **MANY},
        "facts": [{"label": "Size", "value": "38", "note": None, **ONE}] * 4,
        "know": [{"lead": "x", "text": None, "anchor": "r-inspect", "question": "x?", **MANY}] * 3,
        "record": {
            "complaints": {"available": False, "url": None, "note": "Not available here yet.", "items": []},
            **{name: [] for name in ("inspections", "fines", "owners", "rcfe_reports")},
            **dict.fromkeys(["staffing", "rehab", "money", "citations"]),
        },
        "cost": {"kind": "not_public", "listed_charge": None, "county_range": None, "ask_items": ["a"] * 5},
        "cant_tell": [{"lead": "Whether a bed is open today.", "text": None}],
        "concern": {"regulator": "cdph", "complaint_url": URL, "county": "San Mateo"},
        "sources": [CMS],
        "coverage": [{"source": "cms", "since": "2023-10-27", "note": None}],
        **{name: [] for name in ("questions_more", "call_first", "tiles", "faq", "nearby")},
        **dict.fromkeys(["care", "license", "owner_change", "closed_on", "stars"]),
    }
    return copy.deepcopy(page | changes)


CITY = WHERE | {"v": 1, "state": "ca", "slug": "redwood-city", "name": "Redwood City", "robots": "index"}
CITY |= {"data_changed_at": NOW, "chunk_key": "ca-san-mateo", "facility_count": 1}
CITY |= {"items": [], "faq": [], "sources": [CMS]}
CHUNK = {"v": 1, "key": "ca-san-mateo", "state": "ca", "county": "San Mateo", "neighbors": []}
CHUNK |= {"items": [facility()["card"]], "sources": [CMS]}
PLACE = WHERE | {"key": "zip:94062", "kind": "zip", "norm": "94062", "label": "94062", "state": "ca"}
PLACE |= {"city": "Redwood City", "city_slug": None, "chunk_key": "ca-san-mateo", "facility_count": 1}
FRESHNESS = {"source": "cms", "name": "Medicare", "url": URL, "expected_days": 45, "as_of": None}
FRESHNESS |= {"last_success_at": None, "last_checked_at": NOW, "status": "ok", "note": None}


@pytest.fixture
def work(tmp_path):
    conn = workdb.connect(tmp_path / "work.sqlite")
    yield conn
    conn.close()


class Answer:
    status_code = 200

    def __init__(self, body):
        self.json = lambda: body

    def raise_for_status(self):
        pass


class Cloudflare:
    """Stands in for requests.Session: runs the SQL in SQLite, with the real PAGES tables."""

    def __init__(self):
        self.db = sqlite3.connect(":memory:", isolation_level=None)
        self.db.row_factory = sqlite3.Row
        for file in sorted((d1.ROOT / "migrations" / "pages").glob("*.sql")):
            self.db.executescript(file.read_text())
        self.size = 0
        self.purged = []
        self.purge_works = True
        self.site = "https://familycarecheck.com"

    def get(self, url, **_):
        assert url == f"{self.site}/api/health"
        return Answer({"ok": True, "version": "abc123"})

    def post(self, url, *, json, **_):
        if url.endswith("/purge_cache"):
            self.purged += json["files"]
            return Answer({"success": self.purge_works})
        rows = [dict(row) for row in self.db.execute(json["sql"], json.get("params", []))]
        return Answer({"success": True, "result": [{"results": rows, "meta": {"size_after": self.size}}]})


@pytest.fixture
def cloudflare(monkeypatch):
    for name in ("CLOUDFLARE_ACCOUNT_ID", "FCC_D1_PAGES_ID", "CF_ETL_TOKEN", "CF_ZONE_ID"):
        monkeypatch.setenv(name, "x")
    monkeypatch.setattr(d1.time, "sleep", lambda seconds: None)
    return Cloudflare()


def publish_live(work, cloudflare):
    db, size, purge = publish.live(cloudflare)
    return publish.publish(work, db, db_bytes=size, purge=purge)


def build(conn, kind, key, value):
    """What the page builders do."""
    text = json.dumps(value)
    conn.execute(
        "INSERT INTO page_outputs (kind, key, json, hash) VALUES (?, ?, ?, ?)"
        " ON CONFLICT (kind, key) DO UPDATE SET json = excluded.json, hash = excluded.hash",
        (kind, key, text, hashlib.sha256(text.encode()).hexdigest()),
    )
    conn.commit()


def slugs(db):
    return [row["slug"] for row in db.select("SELECT slug FROM facility_pages ORDER BY slug")]


def meta(db):
    return {row["key"]: row["value"] for row in db.select("SELECT key, value FROM meta")}


@pytest.mark.skipif(not d1.WRANGLER.exists(), reason="needs npm ci")
def test_publishes_valid_changes_only_and_never_deletes(work, tmp_path):
    subprocess.run(
        [d1.WRANGLER, "d1", "migrations", "apply", "PAGES", "--local", "--persist-to", tmp_path / "d1"],
        cwd=d1.ROOT,
        check=True,
        capture_output=True,
    )
    pages = d1.D1.local("fcc-pages-local", persist_to=tmp_path / "d1")
    purged = []
    build(work, "facility", "oak-home-ca", facility())
    build(work, "facility", "elm-home-ca", facility("elm-home-ca", "Elm Home"))
    build(work, "facility", "bad-home-ca", facility("bad-home-ca", status="unknown"))
    result = publish.publish(work, pages, db_bytes=0, purge=purged.extend)
    assert not result.ok
    assert "Published 2 of 3" in result.message and "facility bad-home-ca" in result.message
    assert slugs(pages) == ["elm-home-ca", "oak-home-ca"]
    stored = pages.select("SELECT hex(model) AS model FROM facility_pages WHERE slug = 'oak-home-ca'")
    assert json.loads(gzip.decompress(bytes.fromhex(stored[0]["model"]))) == facility()
    assert purged == ["/facility/elm-home-ca", "/facility/oak-home-ca"]
    assert meta(pages)["data_version"] == "1"
    assert meta(pages)["generated_at"].endswith("Z")

    # One page renamed and two outputs gone: one purge, and the missing page stays live.
    purged.clear()
    work.execute("DELETE FROM page_outputs WHERE key IN ('elm-home-ca', 'bad-home-ca')")
    build(work, "facility", "oak-home-ca", facility(name="Maple Home"))
    assert publish.publish(work, pages, db_bytes=0, purge=purged.extend).ok
    assert purged == ["/facility/oak-home-ca"]
    assert slugs(pages) == ["elm-home-ca", "oak-home-ca"]
    names = "SELECT count(*) AS n FROM facility_names_fts WHERE facility_names_fts MATCH ?"
    assert [pages.select(names, [word])[0]["n"] for word in ("maple", "oaks", "elm")] == [1, 0, 1]
    assert meta(pages)["data_version"] == "2"

    # Nothing new: PAGES isn't touched at all.
    assert publish.publish(work, None, db_bytes=0, purge=None).ok


def test_every_other_kind_is_stored_and_purged_by_the_workers_cache_key(work, cloudflare):
    build(work, "search_chunk", "ca-san-mateo", CHUNK)
    build(work, "city", "ca/redwood-city", CITY)
    build(work, "place", "zip:94062", PLACE)
    build(work, "alias", "old-oak", {"alias": "old-oak", "slug": "oak-home-ca"})
    build(work, "freshness", "cms", FRESHNESS)
    result = publish_live(work, cloudflare)
    assert result.ok, result.message
    for table in ("search_chunks", "city_pages", "places_lookup", "facility_aliases", "source_freshness"):
        assert cloudflare.db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 1
    assert set(cloudflare.purged) == {
        f"https://familycarecheck.com{path}?fcc-version=abc123"
        for path in (
            "/data-we-use",
            "/data/index/ca-san-mateo.json",
            "/facility/old-oak",
            "/places/ca",
            "/places/ca/redwood-city",
        )
    }


def test_the_site_address_can_be_changed_and_without_a_zone_nothing_is_purged(
    work, cloudflare, monkeypatch, capsys
):
    build(work, "facility", "oak-home-ca", facility())
    assert publish_live(work, cloudflare).ok
    assert cloudflare.purged == ["https://familycarecheck.com/facility/oak-home-ca?fcc-version=abc123"]

    cloudflare.site = "https://family-care-check.example.workers.dev"
    monkeypatch.setenv("FCC_SITE_URL", cloudflare.site)
    cloudflare.purged.clear()
    build(work, "facility", "oak-home-ca", facility(name="Maple Home"))
    assert publish_live(work, cloudflare).ok
    assert cloudflare.purged == [f"{cloudflare.site}/facility/oak-home-ca?fcc-version=abc123"]

    monkeypatch.delenv("CF_ZONE_ID")
    cloudflare.purged.clear()
    build(work, "facility", "oak-home-ca", facility(name="Elm Home"))
    assert publish_live(work, cloudflare).ok
    assert cloudflare.purged == []
    assert "CF_ZONE_ID is not set" in capsys.readouterr().err
    assert cloudflare.db.execute("SELECT name FROM facility_pages").fetchone()[0] == "Elm Home"


def test_stops_before_writing_when_the_database_would_pass_400_mb(work, cloudflare):
    build(work, "facility", "oak-home-ca", facility())
    cloudflare.size = 400_000_000 - 1_000
    result = publish_live(work, cloudflare)
    assert not result.ok and "400 MB" in result.message
    assert cloudflare.db.execute("SELECT count(*) FROM facility_pages").fetchone()[0] == 0
    assert cloudflare.purged == []

    cloudflare.size = 399_000_000
    assert publish_live(work, cloudflare).ok


def test_the_daily_cap_holds_the_rest_for_the_next_utc_day_and_lists_wait_for_their_pages(
    work, cloudflare, monkeypatch
):
    def stored():
        tables = ("facility_pages", "search_chunks", "city_pages", "places_lookup")
        return [cloudflare.db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] for table in tables]

    today = ["2026-12-08"]
    monkeypatch.setattr(publish, "_utc_day", lambda: today[0])
    monkeypatch.setattr(publish, "BATCH", 2)
    monkeypatch.setattr(publish, "DAILY_ITEMS", 5)
    for slug in ("ash-home-ca", "elm-home-ca", "fir-home-ca", "oak-home-ca"):
        build(work, "facility", slug, facility(slug))
    for key in ("ca-san-mateo", "ca-marin"):  # neighbors, so one must not go without the other
        build(work, "search_chunk", key, CHUNK | {"key": key})
    build(work, "city", "ca/redwood-city", CITY)
    build(work, "place", "zip:94062", PLACE)

    result = publish_live(work, cloudflare)
    assert result.ok and "Published 4 of 8" in result.message and "Held back 4" in result.message
    assert stored() == [4, 0, 0, 0]
    # The same day, again: the 4 still count.
    assert "Published 0 of 4" in publish_live(work, cloudflare).message
    assert stored() == [4, 0, 0, 0]

    today[0] = "2026-12-09"
    result = publish_live(work, cloudflare)
    assert result.ok and result.message == "Published 4 of 4."
    assert stored() == [4, 2, 1, 1]


def test_a_batch_that_failed_still_counts_toward_the_daily_cap(work, cloudflare, monkeypatch):
    monkeypatch.setattr(publish, "DAILY_ITEMS", 1)
    build(work, "facility", "oak-home-ca", facility())
    cloudflare.purge_works = False  # after the row was written
    assert "Stopped" in publish_live(work, cloudflare).message
    assert "Held back 1" in publish_live(work, cloudflare).message


def test_after_a_failed_purge_the_next_run_repairs_the_page_even_if_the_build_went_back(work, cloudflare):
    build(work, "facility", "oak-home-ca", facility())
    assert publish_live(work, cloudflare).ok
    build(work, "facility", "oak-home-ca", facility(name="Wrong Home"))
    cloudflare.purge_works = False
    result = publish_live(work, cloudflare)
    assert not result.ok and "Published 0 of 1" in result.message

    build(work, "facility", "oak-home-ca", facility())
    cloudflare.purge_works = True
    cloudflare.purged.clear()
    assert publish_live(work, cloudflare).ok
    assert cloudflare.purged == ["https://familycarecheck.com/facility/oak-home-ca?fcc-version=abc123"]
    assert cloudflare.db.execute("SELECT name FROM facility_pages").fetchone()[0] == "Oak’s Home"


def test_a_local_run_leaves_the_live_run_its_work(work, cloudflare, monkeypatch, tmp_path):
    build(work, "facility", "oak-home-ca", facility())
    monkeypatch.setenv("FCC_WORKDB_PATH", str(tmp_path / "work.sqlite"))
    for _ in range(2):  # the second time for a new, empty local database
        local = publish.live(Cloudflare())[0]
        monkeypatch.setattr(d1.D1, "local", lambda *_, local=local: local)
        result = publish.run(JobContext("publish", ["--local"]))
        assert result.ok and slugs(local) == ["oak-home-ca"]
    assert "Published 1 of 1" in publish_live(work, cloudflare).message


@pytest.mark.parametrize(
    ("key", "changes", "problem"),
    [
        ("other-home", {}, "key should be"),
        ("oak-home-ca", {"identity": {**ONE, "source_id": "hcai"}}, "sources.*hcai"),
        ("oak-home-ca", {"address": {**facility()["address"], "lat": float("nan")}}, "NaN"),
    ],
)
def test_refuses_what_the_schema_lets_through(key, changes, problem):
    with pytest.raises(ValueError, match=problem):
        publish.KINDS["facility"].row(key, json.dumps(facility(**changes)), "h")
