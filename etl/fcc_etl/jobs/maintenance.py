"""Nightly clean-up of the APP database and the PRIVATE bucket, a backup, and two weekly tasks.

    FCC_ENV=production python -m fcc_etl run maintenance

Every night: deletes expired web-review summaries and saved plans, used or expired email links, and
bill photos from 30 or more days ago, and backs up the work database. Every 7 days: refreshes the
disposable email domains and exports moderation_log. If one step fails, the others still run, and it
is tried again the next night. Last, it counts the bytes in R2, for the site's photo cap.

To restore the work database, unzip a `backups/fcc-{date}.sqlite.gz` from PRIVATE to data/work/fcc.sqlite,
with no job running and no fcc.sqlite-wal or -shm file left beside it.
"""

import gzip
import re
import shutil
import sqlite3
import tempfile
from collections.abc import Callable
from contextlib import closing
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

from fcc_etl import alerts, config, d1, modlog_export, snapshot, workdb
from fcc_etl.http import Fetcher
from fcc_etl.jobs import JobContext, JobResult

EXPIRED = {
    "web_review_cache": "expires_at <= ?",
    "magic_tokens": "expires_at <= ? OR used_at IS NOT NULL",
    "saved_plans": "expires_at <= ?",
}
PHOTO_DAYS = 30
BACKUPS = "backups/fcc-"
KEEP_BACKUPS = 14
MIN_BACKUP_SHARE = 0.5
"""Of the largest backup's size. connect() makes a new database if the file is lost, and backing that up
would push out the good copies. If the database really shrank, move the old backups out of `backups/`."""

# CC0: https://github.com/disposable-email-domains/disposable-email-domains
DOMAINS_URL = (
    "https://raw.githubusercontent.com/disposable-email-domains/disposable-email-domains"
    "/main/disposable_email_blocklist.conf"
)
DOMAINS_SOURCE = "disposable_domains"
DOMAINS_EVERY_DAYS = 7
MIN_DOMAINS = 5000
"""The list had 10,829 in December 2026. A much shorter one is taken as incomplete."""
MIN_SHARE = 0.8
"""Of the domains we already have."""
_DOMAIN = re.compile(r"[a-z0-9-]+(\.[a-z0-9-]+)+")


def maintain(
    connect: Callable[[], sqlite3.Connection],
    db: d1.D1,
    r2,
    fetcher: Fetcher,
    *,
    private_bucket: str,
    now: datetime,
) -> JobResult:
    """`connect` opens the work database, inside the steps that need it: a broken one can't stop the rest."""

    def with_work(step: Callable[[sqlite3.Connection], str]) -> str:
        with closing(connect()) as work:
            return step(work)

    steps = {
        "Expired rows": lambda: delete_expired(db, now),
        "Bill photos": lambda: delete_photos(db, r2, private_bucket, now),
        "Disposable domains": lambda: with_work(lambda work: refresh_domains(work, db, r2, fetcher, now)),
        "Work database backup": lambda: with_work(lambda work: back_up(work, r2, private_bucket, now.date())),
        "Moderation log": lambda: modlog_export.export(db, r2, now.date()),
        # Last, so it counts what the other steps added and deleted.
        "Stored total": lambda: count_stored(db, r2, private_bucket),
    }
    messages, ok = [], True
    for name, step in steps.items():
        try:
            messages.append(step())
        except Exception as error:  # whatever broke, the other steps must still run
            ok = False
            messages.append(f"{name} FAILED: {type(error).__name__}: {error}")
    return JobResult(ok=ok, message="\n".join(messages))


def delete_expired(db: d1.D1, now: datetime) -> str:
    counts = []
    for table, where in EXPIRED.items():
        gone = db.execute(f"DELETE FROM {table} WHERE {where} RETURNING 1 AS gone", [_js_iso(now)])
        counts.append(f"{len(gone)} {table}")
    return f"Deleted expired rows: {', '.join(counts)}."


def delete_photos(db: d1.D1, r2, bucket: str, now: datetime) -> str:
    """Goes by the files, not price_reports, so a photo whose report is gone is deleted too."""
    cutoff = now - timedelta(days=PHOTO_DAYS)
    old = [item["Key"] for item in _objects(r2, bucket, "bills/") if item["LastModified"] <= cutoff]
    for key in old:
        r2.delete_object(Bucket=bucket, Key=key)
    # By date, because the bucket's own 30-day rule may have deleted the file first.
    db.execute(
        "UPDATE price_reports SET bill_r2_key = NULL WHERE bill_r2_key IS NOT NULL AND created_at <= ?",
        [_js_iso(cutoff)],
    )
    return f"Deleted {len(old)} bill photos."


def back_up(work: sqlite3.Connection, r2, bucket: str, today: date) -> str:
    """Facility ids and the owner's queue decisions exist only in the work database."""
    key = f"{BACKUPS}{today.isoformat()}.sqlite.gz"
    with tempfile.TemporaryDirectory() as folder:
        copy, packed = Path(folder, "fcc.sqlite"), Path(folder, "fcc.sqlite.gz")
        with closing(sqlite3.connect(copy)) as target:
            work.backup(target)  # consistent even while another job writes, unlike copying the file
        with open(copy, "rb") as source, gzip.open(packed, "wb", compresslevel=6) as target:
            shutil.copyfileobj(source, target)
        size = packed.stat().st_size
        largest = max((item["Size"] for item in _objects(r2, bucket, BACKUPS)), default=0)
        if size < MIN_BACKUP_SHARE * largest:
            raise ValueError(
                f"the work database looks lost: {size} bytes zipped, was {largest}. Kept the old backups."
            )
        r2.upload_file(str(packed), bucket, key)
    # Only after the new one is stored.
    keys = sorted(item["Key"] for item in _objects(r2, bucket, BACKUPS))
    for old in keys[:-KEEP_BACKUPS]:
        r2.delete_object(Bucket=bucket, Key=old)
    return f"Backed up the work database to {key}."


def count_stored(db: d1.D1, r2, private_bucket: str) -> str:
    """The site refuses new photos above cap.stored_bytes. R2's free 10 GB is for all buckets together."""
    buckets = (private_bucket, snapshot.raw_bucket())
    total = sum(item["Size"] for bucket in buckets for item in _objects(r2, bucket, ""))
    db.execute("UPDATE stored_bytes SET bytes = ?", [total])
    message = f"R2 holds {total / 1e9:.2f} GB."
    cap = int(db.select("SELECT value_json FROM config WHERE key = 'cap.stored_bytes'")[0]["value_json"])
    if total > cap:
        text = f"{message} The limit is {cap / 1e9:.2f} GB, so the site refuses new photos. 10 GB is free."
        if problems := alerts.send("Family Care Check: file storage is almost full", text):
            raise RuntimeError(" ".join([text, *problems]))
    return message


def _objects(r2, bucket: str, prefix: str) -> list[dict]:
    pages = r2.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix)
    return [item for page in pages for item in page.get("Contents", [])]


def refresh_domains(work: sqlite3.Connection, db: d1.D1, r2, fetcher: Fetcher, now: datetime) -> str:
    last = work.execute(
        "SELECT max(fetched_at) FROM source_releases WHERE source = ? AND status = 'loaded'",
        (DOMAINS_SOURCE,),
    ).fetchone()[0]
    if last and (now.date() - datetime.fromisoformat(last).date()).days < DOMAINS_EVERY_DAYS:
        return "Disposable domains: not due."

    response = fetcher.get(DOMAINS_URL)
    # Until the new list is in, none counts as loaded, so a failure is tried again the next night.
    with work:
        work.execute(
            "UPDATE source_releases SET status = 'superseded' WHERE source = ? AND status = 'loaded'",
            (DOMAINS_SOURCE,),
        )
    release = snapshot.snapshot(
        work,
        r2,
        DOMAINS_SOURCE,
        response.content,
        "txt",
        url=DOMAINS_URL,
        headers=response.headers,
        fetched_at=now,
    )
    lines = {line.strip().lower() for line in response.content.decode().splitlines()}
    new = {line for line in lines if _DOMAIN.fullmatch(line)}
    stored = {row["domain"] for row in db.select("SELECT domain FROM disposable_domains")}
    if len(new) < max(MIN_DOMAINS, MIN_SHARE * len(stored)):
        raise ValueError(f"the new list has only {len(new)} domains, kept the {len(stored)} we have")

    added, gone = sorted(new - stored), sorted(stored - new)
    db.upsert_changed("disposable_domains", [{"domain": domain} for domain in added], "domain", "domain")
    for start in range(0, len(gone), d1.MAX_PARAMS):
        chunk = gone[start : start + d1.MAX_PARAMS]
        db.execute(f"DELETE FROM disposable_domains WHERE domain IN ({', '.join('?' * len(chunk))})", chunk)
    with work:
        work.execute("UPDATE source_releases SET status = 'loaded' WHERE id = ?", (release.id,))
    return f"Disposable domains: {len(added)} added, {len(gone)} removed."


def _js_iso(at: datetime) -> str:
    """As JavaScript's toISOString() writes it: APP times are compared as text."""
    return at.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def run(ctx: JobContext) -> JobResult:
    # First, because it refuses to go on unless this is a production run.
    db = d1.D1(
        "APP",
        database_id=config.require("FCC_D1_APP_ID"),
        account_id=config.require("CLOUDFLARE_ACCOUNT_ID"),
        token=config.require("CF_ETL_TOKEN"),
    )
    bucket = config.require("FCC_R2_PRIVATE_BUCKET")
    r2, now = snapshot.r2_client(), datetime.now(UTC)
    return maintain(workdb.connect, db, r2, Fetcher(), private_bucket=bucket, now=now)
