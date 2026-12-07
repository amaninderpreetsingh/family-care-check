import re
import sqlite3
import subprocess

import pytest

from fcc_etl import cfcache, d1


class FakeD1:
    """Stands in for requests.Session: runs the SQL in SQLite and keeps every request body."""

    def __init__(self):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.execute("CREATE TABLE homes (slug TEXT PRIMARY KEY, n INTEGER, note, hash TEXT, model BLOB)")
        self.db.execute("CREATE TABLE domains (domain TEXT PRIMARY KEY)")
        self.sent = []
        self.busy = 0

    def post(self, url, *, json, headers, timeout):
        if self.busy:
            self.busy -= 1
            return Response({"success": False}, 429, {"Retry-After": "120"})
        self.sent.append(json)
        rows = [dict(row) for row in self.db.execute(json["sql"], json["params"])]
        return Response({"success": True, "errors": [], "result": [{"success": True, "results": rows}]})


class Response:
    def __init__(self, body, status_code=200, headers=None):
        self.body = body
        self.status_code = status_code
        self.headers = headers or {}

    def json(self):
        return self.body


def client(session, name="fcc-pages-test", database_id="1234"):
    return d1.D1(name, database_id=database_id, account_id="acct", token="t", session=session)


def homes(count, size=10):
    return [
        {"slug": f"home-{i}", "n": i, "note": None, "hash": f"h{i}", "model": bytes([i]) * size}
        for i in range(count)
    ]


def test_second_upsert_writes_nothing_and_unlisted_rows_stay():
    fake = FakeD1()
    assert client(fake).upsert_changed("homes", homes(150), "slug", "hash") == 150
    fake.sent.clear()

    assert client(fake).upsert_changed("homes", homes(150), "slug", "hash") == 0
    assert [body["sql"] for body in fake.sent if not body["sql"].startswith("SELECT")] == []

    changed = {**homes(1)[0], "n": 7, "hash": "new"}
    assert client(fake).upsert_changed("homes", [changed], "slug", "hash") == 1
    assert fake.db.execute("SELECT n FROM homes WHERE slug = 'home-0'").fetchone()["n"] == 7
    assert fake.db.execute("SELECT count(*) AS n FROM homes").fetchone()["n"] == 150
    assert not any(re.search("delete|replace", body["sql"], re.IGNORECASE) for body in fake.sent)


def test_statements_stay_under_the_d1_limits():
    fake = FakeD1()
    client(fake).upsert_changed("homes", homes(150, size=9_000), "slug", "hash")
    for body in fake.sent:
        assert len(body["params"]) <= 100
        assert len(body["sql"].encode()) + sum(len(p.encode()) for p in body["params"]) < 100_000
        assert all(isinstance(p, str) for p in body["params"])  # all the HTTP API documents
    stored = fake.db.execute("SELECT n, note, model FROM homes WHERE slug = 'home-149'").fetchone()
    assert tuple(stored) == (149, None, bytes([149]) * 9_000)


def test_a_rate_limit_is_waited_out_and_a_key_only_table_works(monkeypatch):
    waits = []
    monkeypatch.setattr(d1.time, "sleep", waits.append)
    fake = FakeD1()
    fake.busy = 1
    domains = [{"domain": "a.com"}, {"domain": "b.com"}]
    assert client(fake).upsert_changed("domains", domains, "domain", "domain") == 2
    assert client(fake).upsert_changed("domains", domains, "domain", "domain") == 0
    assert waits == [120]


@pytest.mark.parametrize("sql", ["DELETE FROM homes", "INSERT OR REPLACE INTO homes (slug) VALUES ('a')"])
def test_published_rows_cannot_be_deleted(sql):
    fake = FakeD1()
    with pytest.raises(d1.D1Error, match="never deleted"):
        client(fake).execute(sql)
    assert fake.sent == []


@pytest.mark.parametrize(
    ("fcc_env", "in_pytest", "target"),
    [
        ("production", True, {"name": "fcc-pages-production"}),
        ("", False, {"name": "fcc-pages-production"}),
        ("local", False, {"database_id": "PROD-1"}),
        # A live id is a UUID, which says nothing, so any real connection counts as production.
        ("", False, {"session": None}),
        ("", False, {"session": d1.requests.Session()}),
    ],
)
def test_production_is_refused_before_any_request(monkeypatch, fcc_env, in_pytest, target):
    monkeypatch.setenv("FCC_ENV", fcc_env)
    if not in_pytest:
        monkeypatch.setattr(d1, "in_pytest", lambda: False)
    monkeypatch.setattr(d1.requests.Session, "request", lambda *a, **k: pytest.fail("sent a request"))
    fake = FakeD1()
    with pytest.raises(d1.ProdGuardError):
        client(**{"session": fake, **target}).select("SELECT 1")
    with pytest.raises(d1.ProdGuardError):
        cfcache.purge(["https://familycarecheck.com/"], zone_id="z", token="t")
    assert fake.sent == []


@pytest.mark.skipif(not d1.WRANGLER.exists(), reason="needs npm ci")
def test_local_mode_round_trips_through_wrangler(tmp_path):
    subprocess.run(
        [d1.WRANGLER, "d1", "migrations", "apply", "PAGES", "--local", "--persist-to", tmp_path],
        cwd=d1.ROOT,
        check=True,
        capture_output=True,
    )
    db = d1.D1.local("fcc-pages-local", persist_to=tmp_path)
    row = {"key": "ca-x", "hash": "it's; -- ? /* é\n", "json": b"\x1f\x8b\x00"}
    assert db.upsert_changed("search_chunks", [row], "key", "hash") == 1
    assert db.upsert_changed("search_chunks", [row], "key", "hash") == 0
    assert db.select("SELECT hash, hex(json) AS json FROM search_chunks WHERE key = ?", ["ca-x"]) == [
        {"hash": row["hash"], "json": "1F8B00"}
    ]
