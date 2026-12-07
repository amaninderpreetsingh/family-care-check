"""Snapshot first, parse second: keep every source file unchanged in R2, and record where it came from."""

import hashlib
import sqlite3
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime

import boto3
from botocore.config import Config

from fcc_etl import config


@dataclass(frozen=True)
class Release:
    """One `source_releases` row."""

    id: int
    sha256: str
    r2_key: str
    status: str
    """'fetched' until the job that loads it says otherwise."""
    is_new: bool
    """False if this source already gave us these exact bytes, which may not be its latest release:
    a source can go from A to B and back to A. Check that before skipping the load."""


def raw_bucket() -> str:
    return config.get("FCC_R2_RAW_BUCKET", "fcc-raw-local")


def r2_client():
    return boto3.client(
        "s3",
        endpoint_url=f"https://{config.require('CLOUDFLARE_ACCOUNT_ID')}.r2.cloudflarestorage.com",
        aws_access_key_id=config.require("R2_ACCESS_KEY_ID"),
        aws_secret_access_key=config.require("R2_SECRET_ACCESS_KEY"),
        region_name="auto",
        # R2 doesn't support all the checksums boto3 adds by default.
        config=Config(
            request_checksum_calculation="when_required", response_checksum_validation="when_required"
        ),
    )


def snapshot(
    db: sqlite3.Connection,
    r2,
    source: str,
    content: bytes,
    ext: str,
    *,
    url: str,
    headers: Mapping[str, str] | None = None,
    fetched_at: datetime | None = None,
) -> Release:
    """Stores `content` once per sha256 and records the release. Commits `db`.

    Pass the response's `headers`: its Date and ETag are kept. If this source already gave us
    these bytes, their row gets the new url, dates and etag, and keeps its status.
    """
    now = (fetched_at or datetime.now(UTC)).astimezone(UTC)
    headers = headers or {}
    sha256 = hashlib.sha256(content).hexdigest()
    seen = (url, _iso(headers.get("Date")), headers.get("ETag"), now.isoformat(timespec="seconds"))

    row = db.execute(
        "SELECT id, r2_key, status FROM source_releases WHERE source = ? AND sha256 = ?", (source, sha256)
    ).fetchone()
    if row:
        with db:
            db.execute(
                "UPDATE source_releases SET url = ?, http_date = ?, etag = ?, fetched_at = ? WHERE id = ?",
                (*seen, row[0]),
            )
        return Release(row[0], sha256, row[1], row[2], is_new=False)

    # Another source may have stored the same bytes.
    stored = db.execute("SELECT r2_key FROM source_releases WHERE sha256 = ?", (sha256,)).fetchone()
    key = stored[0] if stored else f"raw/{source}/{now:%Y/%m/%d}/{sha256}.{ext}"
    if not stored:
        r2.put_object(Bucket=raw_bucket(), Key=key, Body=content)
    with db:
        cursor = db.execute(
            "INSERT INTO source_releases"
            " (url, http_date, etag, fetched_at, source, sha256, bytes, r2_key, status)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'fetched')",
            (*seen, source, sha256, len(content), key),
        )
    return Release(cursor.lastrowid, sha256, key, "fetched", is_new=True)


def _iso(http_date: str | None) -> str | None:
    try:
        return parsedate_to_datetime(http_date).astimezone(UTC).isoformat(timespec="seconds")
    except (TypeError, ValueError):
        return None
