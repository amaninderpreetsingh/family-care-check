"""Files the owner uploads in the admin, kept at `uploads/{source}/{date}/{sha256}.{ext}` in RAW.

Each gets a `source_releases` row, with the upload time as its fetched_at.
"""

import csv
import hashlib
import io
import sqlite3
import zipfile
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import UTC

import openpyxl
from openpyxl.utils.exceptions import InvalidFileException

from fcc_etl import snapshot
from fcc_etl.jobs import JobResult

MIN_SHARE = 0.8
"""Of the rows we already have. A file with fewer is taken as incomplete."""


@dataclass(frozen=True)
class Loaded:
    label: str
    """What the file holds. It supersedes the last file with the same label."""
    message: str
    published_date: str | None = None


def process(
    db: sqlite3.Connection, r2, source: str, load: Callable[[sqlite3.Connection, int, bytes], Loaded]
) -> JobResult:
    """Loads each new upload, oldest first.

    If `load(db, release_id, content)` raises, the file is refused: the data stays as it was, and the
    file is skipped until someone uploads it again.
    """
    messages, ok = [], True
    for key, uploaded_at in _listing(r2, source):
        sha256 = key.rsplit("/", 1)[-1].split(".")[0]
        if db.execute(
            "SELECT 1 FROM source_releases WHERE source = ? AND sha256 = ? AND fetched_at >= ?",
            (source, sha256, uploaded_at),
        ).fetchone():
            continue
        content = r2.get_object(Bucket=snapshot.raw_bucket(), Key=key)["Body"].read()
        upload = (source, f"r2:{key}", key, sha256, len(content), uploaded_at)
        try:
            if hashlib.sha256(content).hexdigest() != sha256:
                raise ValueError("its content doesn't match its name")
            with db:
                release_id = _record(db, upload, "fetched")
                loaded = load(db, release_id, content)
                db.execute(
                    "UPDATE source_releases SET status = 'superseded'"
                    " WHERE source = ? AND release_label = ? AND status = 'loaded'",
                    (source, loaded.label),
                )
                db.execute(
                    "UPDATE source_releases SET status = 'loaded', release_label = ?, published_date = ?"
                    " WHERE id = ?",
                    (loaded.label, loaded.published_date, release_id),
                )
            messages.append(loaded.message)
        except sqlite3.OperationalError:  # a locked database, not a bad file: try again next run
            raise
        except Exception as error:  # a wrong file can break a parser in any way, and must not block the next
            with db:
                _record(db, upload, "failed")
            ok = False
            messages.append(f"{key} not loaded, kept the last good data: {type(error).__name__}: {error}")
    return JobResult(ok=ok, message="\n".join(messages) or f"No new {source} uploads.")


def _listing(r2, source: str) -> list[tuple[str, str]]:
    pages = r2.get_paginator("list_objects_v2").paginate(
        Bucket=snapshot.raw_bucket(), Prefix=f"uploads/{source}/"
    )
    found = sorted((item["LastModified"], item["Key"]) for page in pages for item in page.get("Contents", []))
    return [(key, at.astimezone(UTC).isoformat(timespec="seconds")) for at, key in found]


def _record(db: sqlite3.Connection, upload: tuple, status: str) -> int:
    return db.execute(
        "INSERT INTO source_releases (source, url, r2_key, sha256, bytes, fetched_at, status)"
        " VALUES (?, ?, ?, ?, ?, ?, ?)"
        " ON CONFLICT (sha256, source) DO UPDATE SET url = excluded.url, r2_key = excluded.r2_key,"
        " fetched_at = excluded.fetched_at, status = excluded.status"
        " RETURNING id",
        (*upload, status),
    ).fetchone()[0]


def replace(db: sqlite3.Connection, table: str, rows: list[dict], where: str = "true") -> None:
    """Swaps the table's rows that match `where` for these."""
    before = db.execute(f"SELECT count(*) FROM {table} WHERE {where}").fetchone()[0]
    if not rows or len(rows) < before * MIN_SHARE:
        raise ValueError(f"only {len(rows)} rows for {table}, which has {before}")
    db.execute(f"DELETE FROM {table} WHERE {where}")
    columns = list(rows[0])
    db.executemany(
        f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({', '.join(f':{name}' for name in columns)})",
        rows,
    )


def read_table(content: bytes) -> Iterator[tuple]:
    """The rows of a CSV file, or of an Excel file's first sheet."""
    if not content.startswith(b"PK"):
        yield from map(tuple, csv.reader(io.StringIO(content.decode("utf-8-sig"), newline="")))
        return
    try:
        book = openpyxl.load_workbook(io.BytesIO(content), read_only=True, data_only=True)
        yield from book.worksheets[0].iter_rows(values_only=True)
    except (zipfile.BadZipFile, InvalidFileException, KeyError, IndexError) as error:
        raise ValueError(f"not a readable Excel file: {error}") from None


def text(value: object) -> str | None:
    """Trimmed, with single spaces. None if empty."""
    return None if value is None else " ".join(str(value).split()) or None
