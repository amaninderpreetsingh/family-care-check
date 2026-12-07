"""Checks Medicare's nursing-home data for a new release, then snapshots and loads its ZIP. Run daily.

Releases come about monthly, on no fixed day. If the Mac was off for a while, every release since
the last one loaded here is fetched, oldest first. The first run takes only the newest: the
archive job loads the rest.
"""

import csv
import io
import sqlite3
import zipfile
from datetime import UTC, date, datetime
from urllib.parse import urljoin

from fcc_etl import workdb
from fcc_etl.cms_loader import PROVIDERS, load_release
from fcc_etl.http import Fetcher, FetchError
from fcc_etl.jobs import JobContext, JobResult
from fcc_etl.robots import BlockedURL
from fcc_etl.snapshot import r2_client, snapshot

SOURCE = "cms"
API = "https://data.cms.gov/provider-data/api/1"
METASTORE = f"{API}/metastore/schemas/dataset/items/{PROVIDERS}"
INDEX = f"{API}/archive/aggregate/theme/nursing-homes/relative"
MAX_WAIT_DAYS = 7
"""How long a release's ZIP may trail its announcement before the job fails."""


def poll(db: sqlite3.Connection, r2, fetcher: Fetcher, today: date) -> JobResult:
    announced = fetcher.get(METASTORE).json()["released"]
    last = db.execute(
        "SELECT max(release_label) FROM source_releases WHERE source = ? AND status = 'loaded'", (SOURCE,)
    ).fetchone()[0]
    if last and last >= announced:
        return JobResult(message=f"Nothing new since {last}.")

    # Addresses come from the index: not every ZIP is in the usual folder.
    zips = {
        item["date"]: item["url"] for item in fetcher.get(INDEX).json()["data"] if item["type"] == "theme"
    }
    due = sorted(day for day in zips if not last or day > last)
    ok, messages = True, []
    for day in due if last else due[-1:]:
        url = urljoin(INDEX, zips[day])
        response = fetcher.get(url)
        release = snapshot(db, r2, SOURCE, response.content, "zip", url=url, headers=response.headers)
        try:
            loaded = load_release(db, release.id, day, io.BytesIO(response.content))
        except (ValueError, csv.Error, zipfile.BadZipFile) as error:
            # Later releases wait, so this one is tried again tomorrow.
            return JobResult(ok=False, message="\n".join([*messages, f"Release {day} is broken: {error}"]))
        messages.append(f"Loaded release {day}: {sum(loaded.rows.values())} rows.")
        if loaded.missing:
            # CMS does this: 2026-08-06 had no citations or penalties. Their rows stay as they were.
            messages.append(f"Warning: release {day} left out {', '.join(loaded.missing)}.")
    if not due or due[-1] < announced:
        messages.append(f"CMS announced {announced}, but its ZIP isn't posted yet.")
        ok = ok and (today - date.fromisoformat(announced)).days <= MAX_WAIT_DAYS
    return JobResult(ok=ok, message="\n".join(messages))


def run(ctx: JobContext) -> JobResult:
    db = workdb.connect()
    try:
        return poll(db, r2_client(), Fetcher(), datetime.now(UTC).date())
    except (FetchError, BlockedURL) as error:
        return JobResult(ok=False, message=str(error))
    finally:
        db.close()
