"""Replays Medicare's past nursing-home releases, oldest first, to keep findings the current file dropped.

    python -m fcc_etl run cms_archive      # once, about 4 GB

Each ZIP goes to R2 before it is loaded. Stop it any time: the next run goes on with the ZIPs that aren't
done. One that can't be fetched or read is skipped, and tried again on the next run.
"""

import csv
import io
import sqlite3
import zipfile
from datetime import UTC, datetime
from urllib.parse import urljoin

from fcc_etl import workdb
from fcc_etl.cms_loader import load_release
from fcc_etl.http import CircuitOpen, Fetcher, FetchError
from fcc_etl.jobs import JobContext, JobResult, cms_current
from fcc_etl.robots import BlockedURL
from fcc_etl.snapshot import r2_client, snapshot

SOURCE = "cms_archive"


def backfill(db: sqlite3.Connection, r2, fetcher: Fetcher) -> JobResult:
    # Addresses come from the index: 2026-08-26 is in another folder than the rest.
    index = fetcher.get(cms_current.INDEX).json()["data"]
    zips = {
        item["date"]: urljoin(cms_current.INDEX, item["url"]) for item in index if item["type"] == "theme"
    }
    done = {
        row[0]
        for row in db.execute(
            "SELECT released_on FROM cms_archive_zips UNION"
            " SELECT release_label FROM source_releases WHERE source = ? AND status = 'loaded'",
            (cms_current.SOURCE,),
        )
    }
    loaded, warnings, problems = 0, [], []
    for day in sorted(zips.keys() - done):
        url = zips[day]
        try:
            response = fetcher.get(url)
            release = snapshot(db, r2, SOURCE, response.content, "zip", url=url, headers=response.headers)
            result = load_release(db, release.id, day, io.BytesIO(response.content), history_only=True)
        except CircuitOpen as error:
            problems.append(f"Stopped at release {day}: {error}")
            break
        except (FetchError, BlockedURL, ValueError, csv.Error, zipfile.BadZipFile) as error:
            problems.append(f"Release {day} failed: {error}")
            continue
        with db:
            db.execute(
                "INSERT INTO cms_archive_zips (released_on, release_id, loaded_at) VALUES (?, ?, ?)",
                (day, release.id, datetime.now(UTC).isoformat(timespec="seconds")),
            )
        loaded += 1
        if result.missing:
            warnings.append(f"Warning: release {day} left out {', '.join(result.missing)}.")
    summary = f"Loaded {loaded} past releases. {len(zips.keys() & done)} were done before."
    audit, harm = db.execute("SELECT count(*), total(scope_severity >= 'G') FROM cms_audit").fetchone()
    hidden = f"Hidden findings to check (view cms_audit): {audit}, {harm:.0f} of them harm or worse."
    return JobResult(ok=not problems, message="\n".join([summary, hidden, *warnings, *problems]))


def run(ctx: JobContext) -> JobResult:
    db = workdb.connect()
    try:
        return backfill(db, r2_client(), Fetcher())
    except (FetchError, BlockedURL) as error:
        return JobResult(ok=False, message=str(error))
    finally:
        db.close()
