"""Loads the middle point of every US ZIP code area (ZCTA) from the Census gazetteer.

    python -m fcc_etl run zcta

Yearly: the new file comes out around September. If it looks wrong, the last good points stay.
"""

import csv
import io
import sqlite3
import zipfile
from datetime import UTC, datetime

from fcc_etl import workdb
from fcc_etl.http import Fetcher, FetchError
from fcc_etl.jobs import JobContext, JobResult
from fcc_etl.snapshot import r2_client, snapshot

FOLDER = "https://www2.census.gov/geo/docs/maps-data/data/gazetteer"
MIN_ROWS = 30_000
"""The 2026 file has 33,791."""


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


def _url(year: int) -> str:
    return f"{FOLDER}/{year}_Gazetteer/{year}_Gaz_zcta_national.zip"


def run(ctx: JobContext) -> JobResult:
    db = workdb.connect()
    try:
        return load(db, r2_client(), Fetcher(), datetime.now(UTC).year)
    finally:
        db.close()
