"""Loads the middle point and county of every California city, town and census-designated place (CDP).

    python -m fcc_etl run places

Yearly, like zcta. If a file looks wrong, the last good data stays. For towns without homes in build_index.
"""

import csv
import io
import re
import sqlite3
import zipfile
from datetime import UTC, datetime

from fcc_etl import workdb
from fcc_etl.build.city_names import normalize
from fcc_etl.http import Fetcher, FetchError
from fcc_etl.jobs import JobContext, JobResult
from fcc_etl.jobs.zcta import FOLDER
from fcc_etl.snapshot import r2_client, snapshot

MIN_ROWS = 1_500
"""The 2026 file has 1,622 in California. A few share a name."""
COUNTIES = "https://www2.census.gov/geo/docs/reference/codes2020/place/st06_ca_place2020.txt"
"""Made once for each 10-year census, like zcta.COUNTIES. It has 1,611 places."""


def parse(content: bytes) -> list[tuple[str, str, float, float]]:
    """(id, name, lat, lng) rows, one for each name. Raises ValueError like zcta.parse()."""
    try:
        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            text = archive.read(archive.namelist()[0]).decode("utf-8-sig")
        rows = [
            (row["NAME"], int(row["ALAND"]), row["GEOID"], float(row["INTPTLAT"]), float(row["INTPTLONG"]))
            for row in csv.DictReader(io.StringIO(text), delimiter="|")
            if row["USPS"] == "CA"
        ]
    except (zipfile.BadZipFile, IndexError, KeyError, TypeError) as error:
        raise ValueError(f"unknown format ({type(error).__name__})") from None
    # A city or town wins over a CDP with the same name, then the one with more land.
    rows.sort(key=lambda row: (row[0].endswith(" CDP"), -row[1]))
    found: dict[str, tuple[str, str, float, float]] = {}
    for full_name, _, id, lat, lng in rows:
        name = re.sub(" (city|town|CDP)$", "", full_name)
        # 'San Buenaventura (Ventura)': people use the second name.
        name = re.sub(r"^.* \((.+)\)$", r"\1", name)
        found.setdefault(normalize(name), (id, name, lat, lng))
    if len(found) < MIN_ROWS:
        raise ValueError(f"it has only {len(found)} California places")
    return list(found.values())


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
        return JobResult(ok=False, message=f"Could not get the places file: {error}")

    release = snapshot(db, r2, "census_places", response.content, "zip", url=url, headers=response.headers)
    try:
        rows = parse(response.content)
    except ValueError as error:
        with db:
            db.execute("UPDATE source_releases SET status = 'failed' WHERE id = ?", (release.id,))
        return JobResult(ok=False, message=f"Kept the last good places. The file was refused: {error}")
    with db:
        db.execute("DELETE FROM census_places")
        db.executemany("INSERT INTO census_places (id, name, lat, lng) VALUES (?, ?, ?, ?)", rows)
        db.execute(
            "UPDATE source_releases SET status = 'loaded', release_label = ? WHERE id = ?",
            (str(year), release.id),
        )
    return JobResult(message=f"Loaded {len(rows)} California places from the {year} file.")


def parse_counties(content: bytes) -> list[tuple[str, str]]:
    """(id, county) rows. Raises ValueError like parse()."""
    try:
        # A place in two counties ('Kings County~~~Tulare County') gets the one the Census lists first.
        rows = [
            (
                row["STATEFP"] + row["PLACEFP"],
                row["COUNTIES"].split("~~~")[0].strip().removesuffix(" County"),
            )
            for row in csv.DictReader(io.StringIO(content.decode("utf-8-sig")), delimiter="|")
        ]
    except (KeyError, TypeError, AttributeError) as error:
        raise ValueError(f"unknown format ({type(error).__name__})") from None
    if len(rows) < MIN_ROWS:
        raise ValueError(f"it has only {len(rows)} places")
    if not all(county for _, county in rows):
        raise ValueError("a place has no county")
    return rows


def load_counties(db: sqlite3.Connection, r2, fetcher: Fetcher) -> JobResult:
    try:
        response = fetcher.get(COUNTIES)
    except FetchError as error:
        return JobResult(ok=False, message=f"Could not get the file of places and counties: {error}")
    release = snapshot(
        db, r2, "census_place_county", response.content, "txt", url=COUNTIES, headers=response.headers
    )
    try:
        rows = parse_counties(response.content)
    except ValueError as error:
        with db:
            db.execute("UPDATE source_releases SET status = 'failed' WHERE id = ?", (release.id,))
        return JobResult(ok=False, message=f"Kept the last good counties. The file was refused: {error}")
    with db:
        db.execute("DELETE FROM census_place_county")
        db.executemany("INSERT INTO census_place_county (id, county) VALUES (?, ?)", rows)
        db.execute("UPDATE source_releases SET status = 'loaded' WHERE id = ?", (release.id,))
    return JobResult(message=f"Loaded the counties of {len(rows)} places.")


def _url(year: int) -> str:
    return f"{FOLDER}/{year}_Gazetteer/{year}_Gaz_place_national.zip"


def run(ctx: JobContext) -> JobResult:
    db = workdb.connect()
    try:
        r2, fetcher = r2_client(), Fetcher()
        results = [load(db, r2, fetcher, datetime.now(UTC).year), load_counties(db, r2, fetcher)]
        return JobResult(all(r.ok for r in results), "\n".join(r.message for r in results))
    finally:
        db.close()
