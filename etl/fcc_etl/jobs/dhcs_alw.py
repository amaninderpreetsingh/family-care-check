"""Loads the DHCS list of Assisted Living Waiver homes the owner uploads each month (CSV or Excel).

    python -m fcc_etl run dhcs_alw

Fails as a reminder when the last good upload is more than 45 days old.
"""

import re
import sqlite3
from datetime import UTC, datetime

from fcc_etl import snapshot, workdb
from fcc_etl.jobs import JobContext, JobResult
from fcc_etl.jobs._uploads import Loaded, process, read_table, replace, text

SOURCE = "dhcs"
EXPECTED_DAYS = 45

COLUMNS = {
    "Number": "provider_number",
    "Legal_Name": "legal_name",
    "Business_Name": "business_name",
    "Capacity_Per_PEU": "capacity",
    "Address": "street",
    "City": "city",
    "County": "county",
    "Zip_Code": "zip",
    "Phone_Number": "phone",
}


def parse(content: bytes) -> list[dict]:
    table = read_table(content)
    # "Zip Code" and "Zip_Code" are the same column.
    header = [(text(name) or "").replace(" ", "_") for name in next(table, ())]
    if missing := set(COLUMNS) - set(header):
        raise ValueError(f"no {', '.join(sorted(missing))} column")
    homes = []
    for line, row in enumerate(table, 2):
        cells = dict(zip(header, map(text, row), strict=False))
        if not any(cells.values()):
            continue
        home = {column: cells.get(name) for name, column in COLUMNS.items()}
        home["zip"] = (home["zip"] or "")[:5]
        if not (home["provider_number"] and home["street"] and home["city"]) or len(home["zip"]) < 5:
            raise ValueError(f"row {line}: no provider number or full address")
        home["capacity"] = int(float(home["capacity"])) if home["capacity"] else None
        digits = re.sub(r"\D", "", home["phone"] or "")
        home["phone"] = digits if len(digits) == 10 else None
        homes.append(home)
    return homes


def load(db: sqlite3.Connection, release_id: int, content: bytes) -> Loaded:
    homes = [home | {"release_id": release_id} for home in parse(content)]
    replace(db, "dhcs_alw_homes", homes)
    return Loaded(label="alw", message=f"DHCS Assisted Living Waiver: {len(homes)} homes.")


def overdue(db: sqlite3.Connection, now: datetime) -> str | None:
    """The reminder, if one is due. A refused file doesn't count as an upload."""
    last = db.execute(
        "SELECT max(fetched_at) FROM source_releases WHERE source = ? AND status IN ('loaded', 'superseded')",
        (SOURCE,),
    ).fetchone()[0]
    if last and (now - datetime.fromisoformat(last)).days <= EXPECTED_DAYS:
        return None
    since = f"since {last[:10]}" if last else "yet"
    return f"ALERT: no DHCS Assisted Living Waiver list {since}. Download it and add it in /admin/uploads."


def run(ctx: JobContext, r2=None, now: datetime | None = None) -> JobResult:
    """`r2` and `now` are for tests."""
    db = workdb.connect()
    try:
        result = process(db, r2 or snapshot.r2_client(), SOURCE, load)
        if alert := overdue(db, now or datetime.now(UTC)):
            return JobResult(ok=False, message=f"{result.message}\n{alert}")
        return result
    finally:
        db.close()
