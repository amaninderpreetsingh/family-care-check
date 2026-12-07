import gzip
import io
import json
import random
import sqlite3
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest

from fcc_etl import d1, modlog_export, workdb
from fcc_etl.jobs import maintenance

NOW = datetime(2026, 12, 7, 11, 0, tzinfo=UTC)
PAST, FUTURE = "2026-12-07T10:59:59.999Z", "2026-12-07T11:00:00.001Z"
DOMAINS = [f"trash{i}.example" for i in range(6000)]


class Cloudflare:
    """Stands in for requests.Session: runs the SQL in SQLite, with the real APP tables."""

    def __init__(self):
        self.db = sqlite3.connect(":memory:", isolation_level=None)
        self.db.row_factory = sqlite3.Row
        for file in sorted((d1.ROOT / "migrations" / "app").glob("*.sql")):
            self.db.executescript(file.read_text())
        self.db.execute("PRAGMA foreign_keys = ON")  # as in D1

    def post(self, url, *, json, **_):
        rows = [dict(row) for row in self.db.execute(json["sql"], json["params"])]
        body = {"success": True, "result": [{"results": rows}]}
        return SimpleNamespace(status_code=200, json=lambda: body)

    def column(self, sql):
        return [row[0] for row in self.db.execute(sql)]


class R2:
    def __init__(self):
        self.objects = {}
        self.now = NOW

    def put_object(self, Bucket, Key, Body, IfNoneMatch=None):
        assert not (IfNoneMatch and (Bucket, Key) in self.objects)
        self.objects[Bucket, Key] = (Body, self.now)

    def upload_file(self, Filename, Bucket, Key):
        self.put_object(Bucket, Key, Path(Filename).read_bytes())

    def get_object(self, Bucket, Key):
        return {"Body": io.BytesIO(self.objects[Bucket, Key][0])}

    def delete_object(self, Bucket, Key):
        del self.objects[Bucket, Key]

    def get_paginator(self, _):
        def paginate(Bucket, Prefix):
            # One object per page, so reading only the first page fails.
            for (bucket, key), (body, at) in sorted(self.objects.items()):
                if bucket == Bucket and key.startswith(Prefix):
                    yield {"Contents": [{"Key": key, "LastModified": at, "Size": len(body)}]}

        return SimpleNamespace(paginate=paginate)

    def keys(self, prefix):
        return [key for _, key in sorted(self.objects) if key.startswith(prefix)]


class Site:
    """The live services, faked, and the nightly run."""

    def __init__(self, work, path):
        self.work, self.path, self.app, self.r2 = work, path, Cloudflare(), R2()
        self.domains = DOMAINS
        self.fetches = 0

    def get(self, url):
        self.fetches += 1
        return SimpleNamespace(content="\n".join(self.domains).encode(), headers={})

    def run(self, days=0):
        self.r2.now = NOW + timedelta(days=days)
        db = d1.D1("fcc-app-test", database_id="1234", account_id="a", token="t", session=self.app)
        return maintenance.maintain(
            lambda: workdb.connect(self.path),
            db,
            self.r2,
            self,
            private_bucket="fcc-private-local",
            now=self.r2.now,
        )

    def log(self, action):
        self.app.db.execute(
            "INSERT INTO moderation_log (actor, object_type, object_id, action)"
            " VALUES ('owner', 'review', '1', ?)",
            [action],
        )


@pytest.fixture(autouse=True)
def sent(monkeypatch):
    """The owner's alerts, as (title, text). Never sent."""
    sent = []
    monkeypatch.setattr(maintenance.alerts, "send", lambda title, text: sent.append((title, text)) or [])
    return sent


@pytest.fixture
def site(tmp_path):
    path = tmp_path / "work.sqlite"
    work = workdb.connect(path)
    yield Site(work, path)
    work.close()


def test_deletes_only_expired_rows_and_used_tokens(site):
    db = site.app.db
    db.execute("INSERT INTO users_emails (id, email_hmac) VALUES (1, ?)", ["a" * 64])
    for name, expires in (("old", PAST), ("live", FUTURE)):
        db.execute("INSERT INTO web_review_cache VALUES (?, '{}', 'm', ?, ?)", [name, expires, expires])
        db.execute(
            "INSERT INTO saved_plans (id, email_id, token_sha256, plan_json, expires_at)"
            " VALUES (?, 1, ?, '{}', ?)",
            [name, "b" * 64, expires],
        )
    for token, expires, used in (("a", PAST, None), ("b", FUTURE, PAST), ("c", FUTURE, None)):
        db.execute(
            "INSERT INTO magic_tokens (token_sha256, email_id, purpose, subject_id, expires_at, used_at)"
            " VALUES (?, 1, 'share', 's', ?, ?)",
            [token * 64, expires, used],
        )

    assert site.run().ok
    assert site.app.column("SELECT facility_id FROM web_review_cache") == ["live"]
    assert site.app.column("SELECT id FROM saved_plans") == ["live"]
    assert site.app.column("SELECT token_sha256 FROM magic_tokens") == ["c" * 64]
    assert site.app.column("SELECT id FROM users_emails") == [1]


def test_deletes_bill_photos_after_30_days_and_keeps_the_price_report(site):
    for name, days in (("old", 30), ("new", 29)):
        at = NOW - timedelta(days=days)
        site.r2.objects["fcc-private-local", f"bills/{name}.jpg"] = (b"x", at)
        site.app.db.execute(
            "INSERT INTO price_reports (submission_id, facility_id, facility_slug, rate_cents, rate_period,"
            " bill_r2_key, created_at, status) VALUES (?, 'f', 'f', 500000, 'month', ?, ?, 'published')",
            [name, f"bills/{name}.jpg", at.strftime("%Y-%m-%dT%H:%M:%S.000Z")],
        )
    long_ago = (b"x", NOW - timedelta(days=90))
    site.r2.objects["fcc-private-local", "bills/no-report.jpg"] = long_ago
    site.r2.objects["fcc-private-local", "other/old.jpg"] = long_ago
    site.r2.objects["fcc-raw-local", "bills/old.jpg"] = long_ago

    assert site.run().ok
    assert site.r2.keys("bills/") == ["bills/new.jpg", "bills/old.jpg"]  # the old one is in RAW
    assert ("fcc-private-local", "bills/old.jpg") not in site.r2.objects
    assert ("fcc-private-local", "other/old.jpg") in site.r2.objects
    assert ("fcc-raw-local", "bills/old.jpg") in site.r2.objects
    reports = site.app.db.execute(
        "SELECT submission_id, rate_cents, bill_r2_key FROM price_reports ORDER BY id"
    )
    assert [tuple(row) for row in reports] == [("old", 500000, None), ("new", 500000, "bills/new.jpg")]


def test_a_failed_run_alerts_the_owner_and_a_clean_one_does_not(site, sent):
    assert site.run().ok
    assert sent == []

    def broken(**_):
        raise OSError("R2 is down")

    site.r2.get_paginator = lambda _: SimpleNamespace(paginate=broken)
    assert not site.run(days=1).ok
    [(title, text)] = sent
    assert "maintenance failed" in title
    assert "Bill photos FAILED: OSError: R2 is down" in text and "Work database backup FAILED" in text


def test_deletes_unconfirmed_submissions_after_7_days_with_their_price_and_photo(site):
    db = site.app.db
    db.execute("INSERT INTO users_emails (id, email_hmac) VALUES (1, ?)", ["a" * 64])
    week_ago, later = "2026-11-30T11:00:00.000Z", "2026-11-30T11:00:00.001Z"
    for name, created, status in (
        ("old", week_ago, "pending"),
        ("new", later, "pending"),
        ("confirmed", week_ago, "awaiting_checks"),
        ("new-link", week_ago, "pending"),  # asked for another email just now
    ):
        shared = [name, created, status]
        db.execute(
            "INSERT INTO reviews (submission_id, created_at, status, facility_id, facility_slug,"
            " relationship, body) VALUES (?, ?, ?, 'f', 'f', 'resident', 'x')",
            shared,
        )
        db.execute(
            "INSERT INTO price_reports (submission_id, created_at, status, facility_id, facility_slug,"
            " bill_r2_key) VALUES (?, ?, ?, 'f', 'f', ?)",
            [*shared, f"bills/{name}.jpg"],
        )
        site.r2.objects["fcc-private-local", f"bills/{name}.jpg"] = (b"x", NOW - timedelta(days=7))
    db.execute(
        "INSERT INTO magic_tokens (token_sha256, email_id, purpose, subject_id, expires_at)"
        " VALUES (?, 1, 'share', 'new-link', ?)",
        ["c" * 64, FUTURE],
    )

    assert site.run().ok
    kept = ["confirmed", "new", "new-link"]
    assert site.app.column("SELECT submission_id FROM reviews ORDER BY 1") == kept
    assert site.app.column("SELECT submission_id FROM price_reports ORDER BY 1") == kept
    assert site.r2.keys("bills/") == sorted(f"bills/{name}.jpg" for name in kept)


def test_an_unconfirmed_submission_takes_its_email_with_it_unless_something_else_needs_it(site):
    db = site.app.db
    week_ago, later = "2026-11-30T11:00:00.000Z", "2026-11-30T11:00:00.001Z"

    def add(table, **row):
        db.execute(
            f"INSERT INTO {table} ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})", [*row.values()]
        )

    place = {"facility_id": "f", "facility_slug": "f"}
    people = [
        "alone",
        "confirmed",
        "pending",
        "price",
        "link",
        "plan",
        "contact",
        "correction",
        "no-submission",
    ]
    ids = {name: number for number, name in enumerate(people, 1)}
    for name, number in ids.items():
        add("users_emails", id=number, email_hmac=f"{number:064}")
        if name != "no-submission":
            old = {"submission_id": name, "email_id": number, "created_at": week_ago, **place}
            add("reviews", **old, relationship="resident", body="x")
            add("price_reports", **old)
    other = {"relationship": "resident", "body": "x", **place}
    add(
        "reviews",
        submission_id="c2",
        email_id=ids["confirmed"],
        created_at=week_ago,
        status="removed",
        removal_reason="names",
        **other,
    )
    add("reviews", submission_id="p2", email_id=ids["pending"], created_at=later, **other)
    add(
        "price_reports",
        submission_id="r2",
        email_id=ids["price"],
        created_at=week_ago,
        status="published",
        **place,
    )
    add(
        "magic_tokens",
        token_sha256="a" * 64,
        email_id=ids["link"],
        purpose="facility_reply",
        subject_id="1",
        expires_at=FUTURE,
    )
    add("saved_plans", id="s", email_id=ids["plan"], token_sha256="b" * 64, plan_json="{}", expires_at=FUTURE)
    add("facility_contacts", email_id=ids["contact"], contact_name="x", **place)
    add("correction_requests", email_id=ids["correction"], field="x", claim="x", **place)

    assert site.run().ok
    assert site.app.column("SELECT submission_id FROM reviews ORDER BY 1") == ["c2", "p2"]
    assert site.app.column("SELECT submission_id FROM price_reports") == ["r2"]
    kept = site.app.column("SELECT id FROM users_emails ORDER BY id")
    assert [people[number - 1] for number in kept] == people[1:]


def test_raw_is_kept_on_a_night_the_backup_failed(site, monkeypatch):
    key = "raw/cdss_reports/loaded.html"
    site.r2.objects["fcc-raw-local", key] = (b"x", NOW)
    with site.work:
        site.work.execute(
            "INSERT INTO source_releases (source, url, sha256, bytes, fetched_at, r2_key, status)"
            " VALUES ('cdss_reports', 'https://x', 'x', 1, ?, ?, 'loaded')",
            (NOW.isoformat(timespec="seconds"), key),
        )

    def broken(*_):
        raise OSError("R2 is down")

    with monkeypatch.context() as patch:
        patch.setattr(site.r2, "upload_file", broken)
        result = site.run()
    assert not result.ok and "Work database backup FAILED" in result.message
    assert site.r2.keys("raw/cdss_reports/") == [key]

    assert site.run(days=1).ok
    assert site.r2.keys("raw/cdss_reports/") == []


def test_raw_drops_loaded_archives_and_reports_and_old_snapshots(site):
    def stored(key, source, days, status="loaded"):
        at = NOW - timedelta(days=days)
        site.r2.objects["fcc-raw-local", key] = (b"x" * 100, at)
        with site.work:
            site.work.execute(
                "INSERT INTO source_releases (source, url, sha256, bytes, fetched_at, r2_key, status)"
                " VALUES (?1, 'https://x', ?2, 100, ?3, ?2, ?4)",
                (source, key, at.isoformat(timespec="seconds"), status),
            )

    # Files that can be downloaded again go as soon as they are loaded.
    stored("raw/cms_archive/loaded.zip", "cms_archive", 0)
    stored("raw/cms_archive/broken.zip", "cms_archive", 0, "failed")
    stored("raw/cdss_reports/loaded.html", "cdss_reports", 0)
    stored("raw/cdss_reports/broken.html", "cdss_reports", 0, "failed")
    # The same file is also cms's newest snapshot.
    stored("raw/cms_archive/shared.zip", "cms_archive", 0)
    stored("raw/cms_archive/shared.zip", "cms", 0)
    # The rest: the newest 3, and anything under 30 days old.
    for days in (1, 2, 3, 29, 30):
        stored(f"raw/cdss/{days:02}.csv", "cdss", days)
    for days in (40, 50, 60, 70):
        stored(f"raw/pbj/{days}.gz", "pbj", days)
    # Not snapshots we can fetch again.
    for days in (40, 50, 60, 70):
        stored(f"uploads/hcai/{days}.csv", "hcai", days)
    site.r2.objects["fcc-private-local", "backups/fcc-2025-01-01.sqlite.gz"] = (b"x", NOW)

    result = site.run()
    assert result.ok, result.message
    assert "Deleted 4 files from RAW: 400 bytes freed." in result.message
    assert [key for key in site.r2.keys("raw/") if "disposable_domains" not in key] == [
        "raw/cdss/01.csv",
        "raw/cdss/02.csv",
        "raw/cdss/03.csv",
        "raw/cdss/29.csv",
        "raw/cdss_reports/broken.html",
        "raw/cms_archive/broken.zip",
        "raw/cms_archive/shared.zip",
        "raw/pbj/40.gz",
        "raw/pbj/50.gz",
        "raw/pbj/60.gz",
    ]
    assert len(site.r2.keys("uploads/")) == 4
    assert "backups/fcc-2025-01-01.sqlite.gz" in site.r2.keys("backups/")


class Huge(bytes):
    """A file of 6.99 GB."""

    def __len__(self):
        return 6_990_000_000


def test_counts_both_buckets_and_alerts_the_owner_only_over_7_gb(site, sent):
    old = NOW - timedelta(days=30)
    site.r2.objects["fcc-private-local", "bills/old.jpg"] = (b"x" * 1_000_000, old)
    site.r2.objects["fcc-private-local", "bills/new.jpg"] = (b"x" * 3000, NOW)
    site.r2.objects["fcc-raw-local", "cms/a.zip"] = (b"x" * 5000, old)
    site.app.db.execute("UPDATE stored_bytes SET bytes = 7000000000")

    assert site.run().ok
    assert ("fcc-private-local", "bills/old.jpg") not in site.r2.objects
    # Includes tonight's backup and disposable-domains file.
    assert site.app.column("SELECT bytes FROM stored_bytes") == [
        sum(len(body) for body, _ in site.r2.objects.values())
    ]
    assert sent == []

    site.r2.objects["fcc-raw-local", "cms/b.zip"] = (Huge(), NOW)
    assert site.run().ok
    assert sent == []
    site.r2.objects["fcc-private-local", "bills/new.jpg"] = (b"x" * 10_000_000, NOW)
    assert site.run().ok
    assert len(sent) == 1


def test_backs_up_the_work_database_nightly_and_keeps_the_last_7(site, tmp_path):
    for night in range(16):
        with site.work:
            site.work.execute(
                "INSERT INTO job_runs (job, started_at, status) VALUES (?, 'x', 'ok')", [f"night {night}"]
            )
        assert site.run(days=night).ok
    keys = site.r2.keys("backups/")
    assert len(keys) == 7
    assert (keys[0], keys[-1]) == ("backups/fcc-2026-12-16.sqlite.gz", "backups/fcc-2026-12-22.sqlite.gz")

    restored = tmp_path / "restored.sqlite"
    restored.write_bytes(gzip.decompress(site.r2.objects["fcc-private-local", keys[-1]][0]))
    conn = sqlite3.connect(restored)
    assert conn.execute("SELECT count(*), max(id) FROM job_runs").fetchone() == (16, 16)
    conn.close()


def test_a_lost_work_database_never_replaces_a_good_backup(site, tmp_path):
    with site.work:
        site.work.execute(
            "INSERT INTO job_runs (job, started_at, status, message) VALUES ('x', 'x', 'ok', ?)",
            [random.Random(1).randbytes(200_000).hex()],
        )
    assert site.run().ok
    good = dict(site.r2.objects)

    site.path = tmp_path / "lost.sqlite"  # connect() makes a new, empty one
    for night in (0, 1):
        result = site.run(days=night)
        assert not result.ok and "Work database backup FAILED" in result.message
        assert site.r2.keys("backups/") == ["backups/fcc-2026-12-07.sqlite.gz"]
    key = ("fcc-private-local", "backups/fcc-2026-12-07.sqlite.gz")
    assert site.r2.objects[key] == good[key]


def test_disposable_domains_refresh_weekly_and_a_cut_off_list_changes_nothing(site):
    stored = "SELECT domain FROM disposable_domains ORDER BY domain"
    assert site.run().ok
    assert site.app.column(stored) == sorted(DOMAINS)

    site.domains = [*DOMAINS[1:], "new.example"]
    assert site.run(days=6).ok
    assert site.fetches == 1
    assert site.run(days=7).ok
    assert site.app.column(stored) == sorted(site.domains)

    good = site.domains
    site.domains = DOMAINS[:100]
    site.log("removed")
    failed = site.run(days=14)
    assert not failed.ok and "only 100 domains" in failed.message
    assert site.app.column(stored) == sorted(good)
    assert site.r2.keys("modlog/") == ["modlog/2026-12-21.jsonl"]  # the other steps still ran

    site.domains = good  # tried again the next night, not a week later
    assert site.run(days=15).ok
    assert site.fetches == 4


def test_modlog_exports_new_rows_weekly_in_one_chain(site):
    site.log("held")
    site.log("published")
    assert site.run().ok
    site.log("removed")
    assert site.run(days=6).ok
    assert site.r2.keys("modlog/") == ["modlog/2026-12-07.jsonl"]
    assert site.run(days=7).ok
    assert site.r2.keys("modlog/") == ["modlog/2026-12-07.jsonl", "modlog/2026-12-14.jsonl"]

    text = "".join(site.r2.objects["fcc-raw-local", key][0].decode() for key in site.r2.keys("modlog/"))
    rows, _ = modlog_export.verify(text.splitlines())
    assert [(row["id"], row["action"]) for row in rows] == [(1, "held"), (2, "published"), (3, "removed")]


def edit_export(site):
    key = ("fcc-raw-local", "modlog/2026-12-07.jsonl")
    body, at = site.r2.objects[key]
    lines = [json.loads(line) for line in body.decode().splitlines()]
    lines[0]["row"]["action"] = "published"
    site.r2.objects[key] = ("".join(json.dumps(line) + "\n" for line in lines).encode(), at)


def edit_database(site):
    site.app.db.execute("DROP TRIGGER moderation_log_no_update")
    site.app.db.execute("UPDATE moderation_log SET action = 'published' WHERE id = 1")


def delete_from_database(site):
    site.app.db.execute("DROP TRIGGER moderation_log_no_delete")
    site.app.db.execute("DELETE FROM moderation_log WHERE id = 1")


@pytest.mark.parametrize("tamper", [edit_export, edit_database, delete_from_database])
def test_a_changed_modlog_row_is_reported_and_nothing_is_added(site, tamper):
    site.log("removed")
    site.log("held")
    assert site.run().ok
    tamper(site)
    site.log("published")

    result = site.run(days=7)
    assert not result.ok
    assert "moderation_log row 1 " in result.message
    assert site.r2.keys("modlog/") == ["modlog/2026-12-07.jsonl"]
