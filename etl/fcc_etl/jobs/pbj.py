"""Loads CMS's payroll staffing data (PBJ) for California nursing homes into `pbj_quarters`.

    python -m fcc_etl run pbj

A new quarter comes out about every 3 months. It is 21 pages with 15 seconds between them, and a
stopped run goes on from the last page it got. A quarter is loaded whole or not at all.
"""

import gzip
import json
import sqlite3
from collections import defaultdict
from datetime import date, datetime

from fcc_etl import snapshot, workdb
from fcc_etl.http import Fetcher, FetchError
from fcc_etl.jobs import JobContext, JobResult
from fcc_etl.robots import BlockedURL

SOURCE = "pbj"
CATALOG = "https://data.cms.gov/data.json"
# Never /data-api/v1/download-request, which robots.txt disallows.
API = "https://data.cms.gov/data-api/v1/dataset"
TITLE = "Payroll Based Journal Daily Nurse Staffing"
PAGE_SIZE = 5000
MIN_HOMES = 1000
"""California had 1,146 in April to June 2026."""

RN = ("Hrs_RNDON", "Hrs_RNadmin", "Hrs_RN")
LPN = ("Hrs_LPNadmin", "Hrs_LPN")
AIDE = ("Hrs_CNA", "Hrs_NAtrn", "Hrs_MedAide")
NURSING = RN + LPN + AIDE
HANDS_ON = ("Hrs_RN", "Hrs_LPN", "Hrs_CNA")
CONTRACT = tuple(f"{column}_ctr" for column in HANDS_ON)


def find_latest(catalog: dict) -> tuple[str, str, str]:
    """The newest quarter's (dataset id, date modified, first day)."""
    quarters = [d for d in catalog["dataset"] if d["title"].startswith(TITLE)]
    if not quarters:
        raise ValueError("no PBJ nurse staffing in the CMS catalog")
    newest = max(quarters, key=lambda d: d["temporal"][0]["startDate"])
    # The address marked "latest" moves to the next quarter, so a download could mix two.
    for item in newest["distribution"]:
        if item.get("format") == "API" and item.get("description") != "latest":
            dataset_id = item["accessURL"].removeprefix(f"{API}/").removesuffix("/data")
            return dataset_id, newest["modified"], newest["temporal"][0]["startDate"]
    raise ValueError("the newest PBJ quarter has no API address")


def download(db: sqlite3.Connection, fetcher: Fetcher, dataset_id: str, modified: str) -> int:
    """Gets the pages we don't have yet into `pbj_pages`. Returns how many rows there should be."""
    california = {"filter[STATE]": "CA"}
    total = fetcher.get(f"{API}/{dataset_id}/data/stats", params=california).json()["found_rows"]
    with db:
        db.execute("DELETE FROM pbj_pages WHERE dataset_id <> ? OR modified <> ?", (dataset_id, modified))
    have = {row["offset"] for row in db.execute('SELECT "offset" FROM pbj_pages')}
    for offset in range(0, total, PAGE_SIZE):
        if offset in have:
            continue
        page = fetcher.get(
            f"{API}/{dataset_id}/data", params=california | {"size": PAGE_SIZE, "offset": offset}
        )
        if len(page.json()) != min(PAGE_SIZE, total - offset):
            raise ValueError(f"the page at {offset} has {len(page.json())} rows")
        with db:
            db.execute(
                "INSERT INTO pbj_pages VALUES (?, ?, ?, ?)", (dataset_id, modified, offset, page.content)
            )
    return total


def aggregate(rows: list[dict], start: str) -> list[dict]:
    """One `pbj_quarters` row per home. Raises ValueError if the rows aren't one whole quarter."""
    first = date.fromisoformat(start)
    quarter = f"{first.year}Q{(first.month + 2) // 3}"
    homes = defaultdict(dict)
    for row in rows:
        if (row["STATE"], row["CY_Qtr"]) != ("CA", quarter):
            raise ValueError(f"a row is for {row['STATE']} {row['CY_Qtr']}, not CA {quarter}")
        if row["WorkDate"] in homes[row["PROVNUM"]]:
            raise ValueError(f"{row['PROVNUM']} has {row['WorkDate']} twice")
        day = {column: float(row[column]) for column in ("MDScensus", *NURSING, *CONTRACT)}
        if not all(0 <= value < float("inf") for value in day.values()):
            raise ValueError(f"{row['PROVNUM']} has a bad number on {row['WorkDate']}")
        homes[row["PROVNUM"]][row["WorkDate"]] = day
    if len(homes) < MIN_HOMES:
        raise ValueError(f"only {len(homes)} homes")

    result = []
    for ccn, by_date in homes.items():
        # As CMS does: days with no residents don't count, and days with no nursing hours do.
        days = {d: day for d, day in by_date.items() if day["MDScensus"]}
        if not days:
            continue
        every = list(days.values())
        weekend = [day for d, day in days.items() if datetime.strptime(d, "%Y%m%d").weekday() >= 5]
        hands_on = _hours(every, HANDS_ON)
        result.append(
            {
                "ccn": ccn,
                "quarter_start": start,
                "days": len(every),
                "residents": _hours(every, ["MDScensus"]) / len(every),
                "rn": _per_resident(every, RN),
                "lpn": _per_resident(every, LPN),
                "aide": _per_resident(every, AIDE),
                "total": _per_resident(every, NURSING),
                "weekend_rn": _per_resident(weekend, RN),
                "weekend_total": _per_resident(weekend, NURSING),
                "contract_share": _hours(every, CONTRACT) / hands_on if hands_on else None,
            }
        )
    return result


def _hours(days: list[dict], columns) -> float:
    return sum(day[column] for day in days for column in columns)


def _per_resident(days: list[dict], columns) -> float | None:
    return _hours(days, columns) / _hours(days, ["MDScensus"]) if days else None


def load(db: sqlite3.Connection, release_id: int, pages: list[bytes], total: int, start: str) -> str:
    """Replaces the quarter, or raises and changes nothing."""
    rows = [row for page in pages for row in json.loads(page)]
    if len(rows) != total:
        raise ValueError(f"{len(rows)} rows, not {total}")
    homes = aggregate(rows, start)
    with db:
        db.execute("DELETE FROM pbj_quarters WHERE quarter_start = ?", (start,))
        for home in homes:
            home["release_id"] = release_id
            db.execute(
                f"INSERT INTO pbj_quarters ({', '.join(home)}) VALUES ({', '.join('?' * len(home))})",
                list(home.values()),
            )
        db.execute(
            "UPDATE source_releases SET status = 'superseded' WHERE source = ? AND status = 'loaded'",
            (SOURCE,),
        )
        db.execute("UPDATE source_releases SET status = 'loaded' WHERE id = ?", (release_id,))
        db.execute("DELETE FROM pbj_pages")
    return f"Loaded payroll staffing for {len(homes)} homes, quarter starting {start}."


def run(ctx: JobContext, fetcher: Fetcher | None = None, r2=None) -> JobResult:
    """`fetcher` and `r2` are for test fakes."""
    fetcher = fetcher or Fetcher()
    db = workdb.connect()
    try:
        dataset_id, modified, start = find_latest(fetcher.get(CATALOG).json())
        url = f"{API}/{dataset_id}/data"
        if db.execute(
            "SELECT 1 FROM source_releases"
            " WHERE source = ? AND status = 'loaded' AND url = ? AND published_date = ?",
            (SOURCE, url, modified),
        ).fetchone():
            return JobResult(message=f"Already have the newest quarter, starting {start}.")

        total = download(db, fetcher, dataset_id, modified)
        pages = [row["content"] for row in db.execute('SELECT content FROM pbj_pages ORDER BY "offset"')]
        # One file per quarter: each line is a page as CMS sent it. Not zipped, it would be 70 MB.
        content = gzip.compress(b"\n".join(pages), mtime=0)
        release = snapshot.snapshot(db, r2 or snapshot.r2_client(), SOURCE, content, "ndjson.gz", url=url)
        try:
            message = load(db, release.id, pages, total, start)
        except (ValueError, KeyError, TypeError):
            with db:  # the next run starts over
                db.execute("DELETE FROM pbj_pages")
                db.execute(
                    "UPDATE source_releases SET status = 'failed' WHERE id = ? AND status <> 'loaded'",
                    (release.id,),
                )
            raise
        with db:
            db.execute(
                "UPDATE source_releases SET release_label = ?, published_date = ? WHERE id = ?",
                (start, modified, release.id),
            )
        return JobResult(message=message)
    except (FetchError, BlockedURL) as error:
        return JobResult(ok=False, message=f"Payroll staffing not fetched. The next run goes on: {error}")
    except (ValueError, KeyError, TypeError) as error:
        return JobResult(ok=False, message=f"Payroll staffing not loaded, kept the last good data: {error!r}")
    finally:
        db.close()
