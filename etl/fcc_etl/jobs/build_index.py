"""Builds the search chunks, city pages and place lookups into `page_outputs`.

    python -m fcc_etl run build_index      # after build_snf and build_rcfe, before publish

If something looks wrong, nothing is written and the last index stays.
"""

import hashlib
import json
import sqlite3
from collections import defaultdict

from fcc_etl import workdb
from fcc_etl.build.index import build, misspelled, read_page, retire
from fcc_etl.jobs import JobContext, JobResult

KINDS = ("search_chunk", "city", "place")
MIN_SHARE = 0.8
"""Of the homes in the last index. Fewer means a builder went wrong."""


def build_index(db: sqlite3.Connection) -> JobResult:
    counties = defaultdict(list)
    for code, county in db.execute("SELECT zip, county FROM zcta_county ORDER BY zip, land DESC, county"):
        counties[code].append(county)
    # An old slug can still have its page here. The site redirects it, so it isn't a second home.
    pages = db.execute(
        "SELECT json FROM page_outputs WHERE kind = 'facility'"
        " AND key NOT IN (SELECT key FROM page_outputs WHERE kind = 'alias')"
    )
    homes = [read_page(json.loads(text), counties) for (text,) in pages]
    zctas = {code: (lat, lng) for code, lat, lng in db.execute("SELECT zip, lat, lng FROM zcta")}
    towns = {
        name: ((lat, lng), county)
        for name, lat, lng, county in db.execute(
            "SELECT name, lat, lng, county FROM census_places LEFT JOIN census_place_county USING (id)"
        )
    }
    before = {
        (kind, key): json.loads(text)
        for kind, key, text in db.execute(
            f"SELECT kind, key, json FROM page_outputs WHERE kind IN ({', '.join('?' * len(KINDS))})", KINDS
        )
    }

    listed = sum(home.listed for home in homes)
    last = sum(len(model["items"]) for (kind, _), model in before.items() if kind == "search_chunk")
    if not listed or listed < last * MIN_SHARE:
        return JobResult(ok=False, message=f"Kept the last index: {listed} open homes now, {last} in it.")
    if not zctas or not counties:
        return JobResult(ok=False, message="Kept the last index: no ZIP codes. Run the zcta job first.")
    try:
        outputs = build(homes, zctas, counties, towns)
    except ValueError as error:
        return JobResult(ok=False, message=f"Kept the last index: {error}")

    retired = {where: retire(where[0], model) for where, model in before.items() if where not in outputs}
    rows = []
    for (kind, key), model in (outputs | retired).items():
        text = json.dumps(model, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
        rows.append((kind, key, text, hashlib.sha256(text.encode()).hexdigest()))
    with db:
        db.executemany(
            "INSERT INTO page_outputs (kind, key, json, hash) VALUES (?, ?, ?, ?)"
            " ON CONFLICT (kind, key) DO UPDATE SET json = excluded.json, hash = excluded.hash"
            " WHERE hash <> excluded.hash",
            rows,
        )
    counts = {name: sum(kind == name for kind, _ in outputs) for name in KINDS}
    misfiled = "".join(
        f"\nCheck {home.card['slug']}: filed under {home.card['county']} County, but ZIP code"
        f" {home.card['zip']} is in {home.likely_county} County."
        for home in homes
        if home.listed and home.likely_county
    )
    doubtful = "".join(
        f"\nIs {wrong!r} a misspelling of {right!r}? If so, add it to build/city_names.py."
        for wrong, right in sorted(misspelled(homes).items())
    )
    return JobResult(
        message=f"Indexed {listed} homes: {counts['search_chunk']} search chunks, {counts['city']} city pages"
        f" and {counts['place']} places. {len(retired)} old ones are now empty.{doubtful}{misfiled}"
    )


def run(ctx: JobContext) -> JobResult:
    db = workdb.connect()
    try:
        return build_index(db)
    finally:
        db.close()
