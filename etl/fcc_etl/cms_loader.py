"""Loads one CMS nursing-home release ZIP into the work database.

Releases can be loaded in any order, and again: the result is the same. If CMS corrected a ZIP but kept
its date, the new content replaces the old, unless a file in it has under half the rows. File and column
names changed over the years, and these work back to January 2019.
"""

import csv
import json
import re
import sqlite3
import zipfile
from collections import Counter
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import BinaryIO

FOOTNOTES = {
    "1": "Newly certified nursing home with less than 12-15 months of data available or the nursing opened"
    " less than 6 months ago, and there were no data to submit or claims for this measure.",
    "2": "Not enough data available to calculate a star rating.",
    "6": "This facility submitted data that did not meet the criteria required to calculate a staffing"
    " measure.",
    "7": "CMS determined that the percentage was not accurate, or data suppressed by CMS for one or more"
    " quarters.",
    "9": "The number of residents or resident stays is too small to report. Call the facility to discuss"
    " this quality measure.",
    "10": "The data for this measure is missing or was not submitted. Call the facility to discuss this"
    " quality measure.",
    "13": "Results are based on a shorter time period than required.",
    "14": "This nursing home is not required to submit data for the Skilled Nursing Facility Quality"
    " Reporting Program.",
    "18": "This facility is not rated due to a history of serious quality issues and is included in the"
    " special focus facility program.",
    "20": "The accuracy of the data for this rating could not be validated by CMS.",
    "21": "The accuracy of the data for this measure could not be validated by CMS.",
    "22": "The street address for this facility could not be matched to latitude/longitude coordinates."
    " Therefore, the latitude/longitude coordinates are based on the facility’s zip code.",
    "23": "This facility did not submit staffing data.",
    "24": "This facility reported a high number of days without a registered nurse onsite.",
    "25": "The accuracy of the staffing data for this measure could not be validated by CMS.",
    "26": "This facility did not submit staffing data or submitted staffing data that is considered to be"
    " invalid for the purpose of calculating turnover. This measure will receive the minimum points for"
    " calculating the overall staffing score and rating.",
    "27": "This facility submitted staffing data that did not meet the criteria required to calculate a"
    " turnover measure. This measure will be excluded from the staffing rating and the staffing score will"
    " be rescaled.",
    "28": "This is an annual measure. Data for individual quarters is not available.",
    "29": "This was a Risk-Based Survey. Unlike a standard inspection, a Risk-Based inspection involves a"
    " shorter visit with a smaller inspection team and is only given to higher performing facilities.",
}
"""CMS's own words (NH_Data_Dictionary.pdf, table 15, November 2026)."""

PROVIDERS, HEALTH, FIRE, PENALTIES = "4pq5-n9py", "r5ix-sfxw", "ifjz-ge4w", "g6vv-u9sr"

# The first match wins, so swing beds come before the program they belong to.
FILES = {
    PROVIDERS: "ProviderInfo",
    HEALTH: "Health(Citations|Deficiencies)",
    FIRE: "FireSafety(Citations|Deficiencies)",
    PENALTIES: "Penalties",
    "y2hd-n93e": "Ownership",
    "tbry-pc2d": "SurveySummary",
    "svdt-c123": "SurveyDates",
    "djen-97ju": "QualityMsr_?MDS",
    "ijh5-nb2v": "QualityMsr_?Claims",
    "6uyb-waub": "Swing.Bed",
    "fykj-qjee": "Skilled.Nursing.Facility.Quality.*Provider.Data",
    "5sqm-2qku": "Skilled.Nursing.Facility.Quality.*National.Data",
    "284v-j9fz": "SNF.VBP.Facility",
    "ujcx-uaut": "SNF.VBP.Aggregate",
    "xcdc-v8bm": "State(US)?Averages",
    "qmdc-9999": "DataCollectionIntervals",
    "tagd-9999": "CitationDescriptions",
    "hicp-9999": "HlthInspecCutpoints",
}

CCN = ("CMS Certification Number (CCN)", "Federal Provider Number", "PROVNUM")
AS_OF = ("Processing Date", "FILEDATE")
IDENTITY = {
    *map(str.lower, CCN),
    *("provider name", "provider address", "address line 1", "city/town", "state", "zip code"),
    *("county/parish", "telephone number", "cms region", "location", "location1", "processing date"),
}
"""Left out of cms_rows: cms_providers has it."""

Row = dict[str, str | None]


@dataclass(frozen=True)
class History:
    table: str
    key: tuple[str, ...]
    required: dict[str, tuple[str, ...]]
    """Our column: CMS's names for it, newest first. The load stops if one is missing."""
    optional: dict[str, tuple[str, ...]]
    finish: Callable[[Iterable[Row]], Iterable[Row]] = iter
    extra: tuple[str, ...] = ()
    """Columns made from the others."""
    only: str = "true"
    """SQL for this dataset's rows, when two share a table."""
    steady: bool = True
    """A file under half the size of the one before it is broken, not news."""

    @property
    def columns(self) -> list[str]:
        return [c for c in (*self.extra, *self.required, *self.optional) if c != "tag_prefix"]


def _citations(rows: Iterable[Row]) -> Iterator[Row]:
    for row in rows:
        if not row["tag_prefix"] or not row["tag"]:
            raise ValueError("a citation has no tag")
        yield row | {"tag": row["tag_prefix"] + row["tag"].zfill(4)}


def _penalties(rows: Iterable[Row]) -> Iterator[Row]:
    seen = Counter()
    names = ("penalty_date", "penalty_type", "fine_amount", "denial_start", "denial_days")
    for row in rows:
        key = "|".join(row[name] or "" for name in names)
        seen[row["ccn"], key] += 1
        yield row | {"penalty_key": f"{key}|{seen[row['ccn'], key]}"}


def _citation_history(survey_type: str) -> History:
    return History(
        "cms_citations",
        ("ccn", "survey_date", "tag", "scope_severity", "survey_type"),
        {
            "ccn": CCN,
            "survey_date": ("Survey Date", "SURVEY_DATE_OUTPUT"),
            "tag_prefix": ("Deficiency Prefix", "DEFPREF"),
            "tag": ("Deficiency Tag Number", "TAG"),
            "scope_severity": ("Scope Severity Code", "SCOPE"),
            "survey_type": ("Survey Type", "SURVEYTYPE"),
            "description": ("Deficiency Description", "TAG_DESC"),
            "correction_status": ("Deficiency Corrected", "DEFSTAT"),
            "corrected_on": ("Correction Date", "STATDATE"),
            "cycle": ("Inspection Cycle", "cycle"),
            "standard": ("Standard Deficiency", "Standard"),
            "complaint": ("Complaint Deficiency", "Complaint"),
        },
        {
            "category": ("Deficiency Category", "CATEGORY"),
            "infection_control": ("Infection Control Inspection Deficiency",),
            "idr": ("Citation under IDR",),
            "iidr": ("Citation under IIDR",),
            "survey_footnote": ("Survey Footnote",),
        },
        finish=_citations,
        only=f"survey_type = '{survey_type}'",
    )


HISTORY = {
    PROVIDERS: History(
        "cms_providers",
        ("ccn",),
        {
            "ccn": CCN,
            "name": ("Provider Name", "PROVNAME"),
            "address": ("Provider Address", "ADDRESS"),
            "city": ("City/Town", "Provider City", "CITY"),
            "state": ("State", "Provider State"),
            "zip": ("ZIP Code", "Provider Zip Code", "ZIP"),
            "county": ("County/Parish", "Provider County Name", "COUNTY_NAME"),
            "phone": ("Telephone Number", "Provider Phone Number", "PHONE"),
            "beds": ("Number of Certified Beds", "BEDCERT"),
            "provider_type": ("Provider Type", "CERTIFICATION"),
            "overall": ("Overall Rating", "OVERALL_RATING"),
            "overall_fn": ("Overall Rating Footnote", "overall_rating_fn"),
            "inspection": ("Health Inspection Rating", "SURVEY_RATING"),
            "inspection_fn": ("Health Inspection Rating Footnote", "survey_rating_fn"),
            "staffing": ("Staffing Rating", "STAFFING_RATING"),
            "staffing_fn": ("Staffing Rating Footnote", "staffing_rating_fn"),
            "qm": ("QM Rating", "QUALITY_RATING"),
            "qm_fn": ("QM Rating Footnote", "quality_rating_fn"),
        },
        {
            "lat": ("Latitude",),
            "lng": ("Longitude",),
            "geocode_fn": ("Geocoding Footnote",),
            "turnover": ("Total nursing staff turnover",),
            "turnover_fn": ("Total nursing staff turnover footnote",),
            "rn_turnover": ("Registered Nurse turnover",),
            "rn_turnover_fn": ("Registered Nurse turnover footnote",),
        },
        extra=("data",),
    ),
    HEALTH: _citation_history("Health"),
    FIRE: _citation_history("Fire Safety"),
    PENALTIES: History(
        "cms_penalties",
        ("ccn", "penalty_key"),
        {
            "ccn": CCN,
            "penalty_date": ("Penalty Date", "pnlty_date"),
            "penalty_type": ("Penalty Type", "pnlty_type"),
            "fine_amount": ("Fine Amount", "fine_amt"),
            "denial_start": ("Payment Denial Start Date", "payden_strt_dt"),
            "denial_days": ("Payment Denial Length in Days", "payden_days"),
        },
        {"fine_id": ("Fine ID",)},
        finish=_penalties,
        extra=("penalty_key",),
        steady=False,  # 34,574 rows in June 2024, 14,540 in December 2026
    ),
}


@dataclass
class Loaded:
    rows: dict[str, int] = field(default_factory=dict)
    """Rows per dataset id."""
    missing: list[str] = field(default_factory=list)
    """Datasets this release left out. Their rows stay as they were."""


def load_release(
    db: sqlite3.Connection,
    release_id: int,
    released_on: str,
    file: str | Path | BinaryIO,
    *,
    history_only: bool = False,
) -> Loaded:
    """Loads a release ZIP that `snapshot()` recorded, and sets its source_releases row to 'loaded'.

    `history_only` skips `cms_rows`, for old releases. Commits after each dataset. A broken one raises
    ValueError, csv.Error or BadZipFile, is left as it was, and sets the release to 'failed'.
    """
    loaded = Loaded()
    as_of = None
    try:
        with zipfile.ZipFile(file) as archive:
            datasets = HISTORY if history_only else FILES
            members = _members(archive, datasets)
            _check_reload(db, released_on, archive, members)
            for dataset in datasets:
                if dataset not in members:
                    loaded.missing.append(dataset)
                    continue
                with archive.open(members[dataset]) as raw:
                    reader = csv.reader(_lines(raw), strict=True)
                    header = [name.strip() for name in next(reader, [])]
                    rows = _checked(reader, header, dataset)
                    if dataset in HISTORY:
                        count, date = _load_history(db, release_id, released_on, dataset, header, rows)
                        as_of = as_of or date
                    else:
                        count = _load_current(db, release_id, released_on, dataset, header, rows)
                    loaded.rows[dataset] = count
        if not loaded.rows:
            raise ValueError("no nursing-home files in the ZIP")
    except Exception:
        with db:
            db.execute("UPDATE source_releases SET status = 'failed' WHERE id = ?", (release_id,))
        raise
    with db:
        db.execute(
            "UPDATE source_releases SET release_label = ?, published_date = ?, status = 'loaded'"
            " WHERE id = ?",
            (released_on, as_of or released_on, release_id),
        )
    return loaded


def _members(archive: zipfile.ZipFile, datasets: Iterable[str]) -> dict[str, zipfile.ZipInfo]:
    """The file for each dataset. Others are ignored: the 2019-08-09 ZIP has two SNF VBP Aggregate files."""
    members = {}
    for info in archive.infolist():
        name = info.filename.rpartition("/")[2]
        # The July 2026 ZIP was made on a Mac: each file has a "._" twin that isn't a CSV.
        if name.startswith("._") or not name.lower().endswith(".csv"):
            continue
        dataset = next((d for d in datasets if re.search(FILES[d], name, re.IGNORECASE)), None)
        if dataset in members:
            raise ValueError(f"two files for {dataset}: {members[dataset].filename}, {info.filename}")
        if dataset:
            members[dataset] = info
    return members


def _check_reload(
    db: sqlite3.Connection, released_on: str, archive: zipfile.ZipFile, members: dict[str, zipfile.ZipInfo]
) -> None:
    """Loading a date again deletes what the new ZIP lacks, so refuse a cut-short one before any change."""
    before = dict(
        db.execute("SELECT dataset, rows FROM cms_loads WHERE released_on = ?", (released_on,)).fetchall()
    )
    for dataset in members.keys() & before.keys():
        with archive.open(members[dataset]) as raw:
            count = sum(1 for row in csv.reader(_lines(raw), strict=True) if row) - 1  # the header
        if count < before[dataset] / 2:
            raise ValueError(
                f"{dataset} has {count} rows, under half of the {before[dataset]} already loaded for"
                f" {released_on}. Nothing was changed."
            )


def _lines(raw: Iterable[bytes]) -> Iterator[str]:
    """Files are UTF-8, but older ones have stray Windows characters."""
    for number, line in enumerate(raw):
        try:
            yield line.decode("utf-8" if number else "utf-8-sig")
        except UnicodeDecodeError:
            yield line.decode("cp1252", "replace")


def _checked(reader: Iterable[list[str]], header: list[str], dataset: str) -> Iterator[list[str]]:
    for number, row in enumerate(reader, 1):
        if not row:  # older files end in blank lines
            continue
        if len(row) != len(header):
            raise ValueError(f"{dataset} row {number} has {len(row)} values for {len(header)} columns")
        yield [value.strip() for value in row]


def _find(header: list[str], names: tuple[str, ...]) -> int | None:
    lower = [name.lower() for name in header]
    return next((lower.index(name.lower()) for name in names if name.lower() in lower), None)


def _json(pairs: Iterable[tuple[str, str]]) -> str:
    return json.dumps({name: value for name, value in pairs if value}, ensure_ascii=False)


def _load_history(
    db: sqlite3.Connection,
    release_id: int,
    released_on: str,
    dataset: str,
    header: list[str],
    rows: Iterable[list[str]],
) -> tuple[int, str | None]:
    """Returns the row count and the date CMS took the data."""
    spec = HISTORY[dataset]
    places = {column: _find(header, names) for column, names in (spec.required | spec.optional).items()}
    if absent := [names[0] for column, names in spec.required.items() if places[column] is None]:
        raise ValueError(f"{dataset} has no column {', '.join(absent)}")
    as_of_place, as_of = _find(header, AS_OF), None

    def records() -> Iterator[Row]:
        nonlocal as_of
        for row in rows:
            if as_of is None and as_of_place is not None:
                as_of = row[as_of_place] or None
            record = {column: None if at is None else row[at] or None for column, at in places.items()}
            if "data" in spec.extra:
                record["data"] = _json(zip(header, row, strict=True))
            yield record

    # Into a temporary table first, so other jobs wait only for the merge.
    columns, key = ", ".join(spec.columns), ", ".join(spec.key)
    db.execute("DROP TABLE IF EXISTS temp.cms_stage")
    db.execute(
        f"CREATE TEMP TABLE cms_stage ({columns}, PRIMARY KEY ({key}),"
        f" CHECK ({' AND '.join(f'{column} IS NOT NULL' for column in spec.key)}))"
    )
    with db:
        try:
            db.executemany(
                f"INSERT INTO cms_stage ({columns}) VALUES ({', '.join(f':{c}' for c in spec.columns)})",
                spec.finish(records()),
            )
        except sqlite3.IntegrityError as error:
            raise ValueError(f"{dataset} has a blank or repeated key: {error}") from None
    count = db.execute("SELECT count(*) FROM cms_stage").fetchone()[0]
    before = db.execute(
        "SELECT rows FROM cms_loads WHERE dataset = ? AND released_on < ? ORDER BY released_on DESC LIMIT 1",
        (dataset, released_on),
    ).fetchone()
    if not count or (spec.steady and before and count < before[0] / 2):
        raise ValueError(f"{dataset} has {count} rows. The release before had {before[0] if before else 0}.")
    if db.execute(f"SELECT 1 FROM cms_stage WHERE NOT ({spec.only})").fetchone():
        raise ValueError(f"{dataset} has rows where {spec.only} is false")

    seen = {"id": release_id, "on": released_on, "dataset": dataset}
    update = ", ".join(f"{c} = excluded.{c}" for c in spec.columns if c not in spec.key)
    gone = (
        "(SELECT min(released_on) FROM cms_loads"
        f" WHERE dataset = :dataset AND released_on > {spec.table}.last_seen_on)"
    )
    # Rows that only an earlier version of this same release had.
    withdrawn = f"{spec.only} AND ({key}) NOT IN (SELECT {key} FROM cms_stage)"
    nearest = "SELECT release_id, released_on FROM cms_loads WHERE dataset = :dataset AND released_on"
    with db:
        _record(db, release_id, released_on, dataset, count)
        db.execute(
            f"DELETE FROM {spec.table} WHERE first_seen_on = :on AND last_seen_on = :on AND {withdrawn}", seen
        )
        db.execute(
            f"UPDATE {spec.table} SET (last_seen_release_id, last_seen_on) ="
            f" ({nearest} < :on ORDER BY released_on DESC LIMIT 1) WHERE last_seen_on = :on AND {withdrawn}",
            seen,
        )
        db.execute(
            f"UPDATE {spec.table} SET (first_seen_release_id, first_seen_on) ="
            f" ({nearest} > :on ORDER BY released_on LIMIT 1) WHERE first_seen_on = :on AND {withdrawn}",
            seen,
        )
        db.execute(
            f"INSERT INTO {spec.table} ({columns}, first_seen_release_id, first_seen_on,"
            f" last_seen_release_id, last_seen_on) SELECT {columns}, :id, :on, :id, :on FROM cms_stage"
            f" WHERE true ON CONFLICT ({key}) DO UPDATE SET {update},"
            " last_seen_release_id = excluded.last_seen_release_id, last_seen_on = excluded.last_seen_on"
            f" WHERE excluded.last_seen_on >= {spec.table}.last_seen_on",
            seen,
        )
        db.execute(
            f"UPDATE {spec.table} SET first_seen_release_id = :id, first_seen_on = :on"
            f" WHERE first_seen_on > :on AND ({key}) IN (SELECT {key} FROM cms_stage)",
            seen,
        )
        db.execute(
            f"UPDATE {spec.table} SET removed_from_source_at = {gone}"
            f" WHERE {spec.only} AND removed_from_source_at IS NOT {gone}",
            seen,
        )
    db.execute("DROP TABLE temp.cms_stage")
    return count, as_of


def _load_current(
    db: sqlite3.Connection,
    release_id: int,
    released_on: str,
    dataset: str,
    header: list[str],
    rows: Iterable[list[str]],
) -> int:
    newer = "SELECT 1 FROM cms_loads WHERE dataset = ? AND released_on > ?"
    if db.execute(newer, (dataset, released_on)).fetchone():
        return 0
    ccn = _find(header, CCN)
    keep = [at for at, name in enumerate(header) if ccn is None or name.lower() not in IDENTITY]
    with db:
        db.execute("DELETE FROM cms_rows WHERE dataset = ?", (dataset,))
        count = db.executemany(
            "INSERT INTO cms_rows (dataset, ccn, release_id, data) VALUES (?, ?, ?, ?)",
            (
                (
                    dataset,
                    None if ccn is None else row[ccn],
                    release_id,
                    _json((header[i], row[i]) for i in keep),
                )
                for row in rows
            ),
        ).rowcount
        if count < 1:
            raise ValueError(f"{dataset} is empty")
        _record(db, release_id, released_on, dataset, count)
    return count


def _record(db: sqlite3.Connection, release_id: int, released_on: str, dataset: str, count: int) -> None:
    db.execute(
        "INSERT OR REPLACE INTO cms_loads (dataset, released_on, release_id, rows) VALUES (?, ?, ?, ?)",
        (dataset, released_on, release_id, count),
    )
