import hashlib
import sqlite3
from datetime import UTC, datetime

import pytest

from fcc_etl.snapshot import snapshot

DAY_1 = datetime(2026, 12, 6, 13, 0, tzinfo=UTC)
DAY_2 = datetime(2026, 12, 7, 13, 0, tzinfo=UTC)
CSV = b"a,b\n1,2\n"
SHA = hashlib.sha256(CSV).hexdigest()
URL = "https://example.gov/file.csv"


class FakeS3:
    def __init__(self):
        self.puts = []

    def put_object(self, *, Bucket, Key, Body):
        self.puts.append((Bucket, Key, Body))


@pytest.fixture
def db():
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.execute(
        "CREATE TABLE source_releases (id INTEGER PRIMARY KEY, source TEXT NOT NULL, url TEXT,"
        " http_date TEXT, etag TEXT, sha256 TEXT NOT NULL, bytes INTEGER, fetched_at TEXT NOT NULL,"
        " r2_key TEXT NOT NULL, status TEXT NOT NULL, UNIQUE (source, sha256))"
    )
    return db


def test_stores_the_file_and_records_the_release(db):
    s3 = FakeS3()
    headers = {"Date": "Sun, 06 Dec 2026 12:59:58 GMT", "ETag": '"v1"'}
    release = snapshot(db, s3, "cdss_rcfe", CSV, "csv", url=URL, headers=headers, fetched_at=DAY_1)

    key = f"raw/cdss_rcfe/2026/12/06/{SHA}.csv"
    assert s3.puts == [("fcc-raw-local", key, CSV)]
    assert release.is_new
    assert dict(db.execute("SELECT * FROM source_releases").fetchone()) == {
        "id": release.id,
        "source": "cdss_rcfe",
        "url": URL,
        "http_date": "2026-12-06T12:59:58+00:00",
        "etag": '"v1"',
        "sha256": SHA,
        "bytes": 8,
        "fetched_at": "2026-12-06T13:00:00+00:00",
        "r2_key": key,
        "status": "fetched",
    }


def test_same_bytes_are_stored_once(db):
    s3 = FakeS3()
    first = snapshot(db, s3, "cdss_rcfe", CSV, "csv", url=URL, fetched_at=DAY_1)
    db.execute("UPDATE source_releases SET status = 'loaded'")
    again = snapshot(db, s3, "cdss_rcfe", CSV, "csv", url=URL, fetched_at=DAY_2)
    other = snapshot(db, s3, "other_source", CSV, "csv", url=URL, fetched_at=DAY_2)

    assert len(s3.puts) == 1
    assert (again.id, again.is_new, again.status) == (first.id, False, "loaded")
    assert other.is_new and other.r2_key == first.r2_key
    rows = db.execute("SELECT source, fetched_at FROM source_releases ORDER BY id").fetchall()
    assert [tuple(row) for row in rows] == [
        ("cdss_rcfe", "2026-12-07T13:00:00+00:00"),
        ("other_source", "2026-12-07T13:00:00+00:00"),
    ]


def test_failed_upload_records_nothing(db):
    class Down:
        def put_object(self, **kwargs):
            raise ConnectionError

    with pytest.raises(ConnectionError):
        snapshot(db, Down(), "cdss_rcfe", CSV, "csv", url=URL)
    assert db.execute("SELECT count(*) FROM source_releases").fetchone()[0] == 0
