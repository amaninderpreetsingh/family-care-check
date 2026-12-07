"""Loads the middle point and the county of every US ZIP code area (ZCTA) from the Census.

    python -m fcc_etl run zcta

Yearly: the new file comes out around September. If a file looks wrong, the last good data stays.
"""

import csv
import io
import re
import sqlite3
import zipfile
from collections import Counter
from datetime import UTC, datetime

from fcc_etl import workdb
from fcc_etl.http import Fetcher, FetchError
from fcc_etl.jobs import JobContext, JobResult
from fcc_etl.snapshot import r2_client, snapshot

FOLDER = "https://www2.census.gov/geo/docs/maps-data/data/gazetteer"
MIN_ROWS = 30_000
"""The 2026 file has 33,791."""
COUNTIES = "https://www2.census.gov/geo/docs/maps-data/data/rel2020/zcta520/tab20_zcta520_county20_natl.txt"
"""Made once for each 10-year census, so the next one is due after 2030."""


def parse(content: bytes) -> list[tuple[str, float, float]]:
    """(zip, lat, lng) rows. Raises ValueError if this isn't the whole file in the format we know."""
    try:
        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            text = archive.read(archive.namelist()[0]).decode("utf-8-sig")
        rows = [
            (row["GEOID"], float(row["INTPTLAT"]), float(row["INTPTLONG"]))
            for row in csv.DictReader(io.StringIO(text), delimiter="|")
        ]
    except (zipfile.BadZipFile, IndexError, KeyError, TypeError) as error:
        raise ValueError(f"unknown format ({type(error).__name__})") from None
    if len(rows) < MIN_ROWS:
        raise ValueError(f"it has only {len(rows)} rows")
    return rows


def load(db: sqlite3.Connection, r2, fetcher: Fetcher, year: int) -> JobResult:
    """Loads `year`'s file, or the year before's if it isn't out yet."""
    try:
        try:
            response = fetcher.get(url := _url(year))
        except FetchError as error:
            if error.status != 404:
                raise
            year -= 1
            response = fetcher.get(url := _url(year))
    except FetchError as error:
        return JobResult(ok=False, message=f"Could not get the ZIP code file: {error}")

    release = snapshot(db, r2, "census_zcta", response.content, "zip", url=url, headers=response.headers)
    try:
        rows = parse(response.content)
    except ValueError as error:
        with db:
            db.execute("UPDATE source_releases SET status = 'failed' WHERE id = ?", (release.id,))
        return JobResult(ok=False, message=f"Kept the last good ZIP codes. The file was refused: {error}")
    with db:
        db.execute("DELETE FROM zcta")
        db.executemany("INSERT INTO zcta (zip, lat, lng) VALUES (?, ?, ?)", rows)
        db.execute(
            "UPDATE source_releases SET status = 'loaded', release_label = ? WHERE id = ?",
            (str(year), release.id),
        )
    return JobResult(message=f"Loaded {len(rows)} ZIP codes from the {year} file.")


def parse_counties(content: bytes) -> list[tuple[str, str, int]]:
    """(zip, county, land) rows. Raises ValueError like parse()."""
    land: Counter[tuple[str, str]] = Counter()
    try:
        for row in csv.DictReader(io.StringIO(content.decode("utf-8-sig")), delimiter="|"):
            # Rows without a ZIP code are land outside every area.
            if code := row["GEOID_ZCTA5_20"]:
                name = re.sub(
                    r" (County|Parish|Municipio|Borough|Census Area)$", "", row["NAMELSAD_COUNTY_20"]
                )
                # Added up: 86514 is in two San Juan counties, in different states.
                land[code, name] += int(row["AREALAND_PART"])
    except (KeyError, TypeError) as error:
        raise ValueError(f"unknown format ({type(error).__name__})") from None
    if (codes := len({code for code, _ in land})) < MIN_ROWS:
        raise ValueError(f"it has only {codes} ZIP codes")
    return [(code, name, area) for (code, name), area in land.items()]


def load_counties(db: sqlite3.Connection, r2, fetcher: Fetcher) -> JobResult:
    try:
        response = fetcher.get(COUNTIES)
    except FetchError as error:
        return JobResult(ok=False, message=f"Could not get the county file: {error}")
    release = snapshot(
        db, r2, "census_zcta_county", response.content, "txt", url=COUNTIES, headers=response.headers
    )
    try:
        counties = parse_counties(response.content)
    except ValueError as error:
        with db:
            db.execute("UPDATE source_releases SET status = 'failed' WHERE id = ?", (release.id,))
        return JobResult(ok=False, message=f"Kept the last good counties. The file was refused: {error}")
    with db:
        db.execute("DELETE FROM zcta_county")
        db.executemany("INSERT INTO zcta_county (zip, county, land) VALUES (?, ?, ?)", counties)
        db.execute("UPDATE source_releases SET status = 'loaded' WHERE id = ?", (release.id,))
    return JobResult(message=f"Loaded {len(counties)} pairs of ZIP code and county.")


def _url(year: int) -> str:
    return f"{FOLDER}/{year}_Gazetteer/{year}_Gaz_zcta_national.zip"


def run(ctx: JobContext) -> JobResult:
    db = workdb.connect()
    try:
        r2, fetcher = r2_client(), Fetcher()
        results = [load(db, r2, fetcher, datetime.now(UTC).year), load_counties(db, r2, fetcher)]
        return JobResult(all(r.ok for r in results), "\n".join(r.message for r in results))
    finally:
        db.close()
