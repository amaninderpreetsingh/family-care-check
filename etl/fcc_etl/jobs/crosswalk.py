"""Gives each nursing home one facility, and ties its Medicare (CCN), CDPH and HCAI ids to it.

    python -m fcc_etl run crosswalk      # after cms_current and cdph_sea

Every home on Medicare's list gets a facility. The state's listing says which ids belong together. If it
can't be downloaded, the newest file in R2 uploads/cdph_listing/ is used.

Ids the listing doesn't settle are matched by name and address, and wait in admin_queue (kind
'crosswalk', key '{ccn}>{id type}:{id}'). Set an item to 'approved' or 'rejected' and the next run
follows it:
- cdph_facid, hcai_oshpd: is this id the home's? Approving also takes it away from another home.
- facility: is this new Medicare number a home we already have? It has the same address, or the same ZIP
  code and phone or nearly the same name. It has no page until you decide. Rejecting gives it its own.
"""

import csv
import hashlib
import io
import json
import sqlite3
from collections import Counter, defaultdict
from datetime import UTC, datetime

from rapidfuzz import fuzz, utils

from fcc_etl import snapshot, workdb
from fcc_etl.http import Fetcher, FetchError
from fcc_etl.jobs import JobContext, JobResult
from fcc_etl.jobs.cdss_rcfe import _slug
from fcc_etl.robots import BlockedURL
from fcc_etl.succession import normalize_address

SOURCE = "cdph_listing"
URL = (
    "https://data.chhs.ca.gov/dataset/3b5b80e8-6b8d-4715-b3c0-2699af6e72e5"
    "/resource/f0ae5731-fef8-417f-839d-54a0ed3a126e/download/health_facility_locations.csv"
)
MIN_SHARE = 0.8
"""Of the homes in the last listing. Fewer is a broken file."""

COLUMNS = {
    "facid": "FACID",
    "ccn": "CCN",
    "hcai_id": "HCAI_ID",
    "name": "FACNAME",
    "street": "ADDRESS",
    "city": "CITY",
    "zip": "ZIP",
    "county": "COUNTY_NAME",
    "capacity": "CAPACITY",
}

SAME_ZIP_NAME = 60
SAME_COUNTY_NAME = NEW_NUMBER_NAME = 80
"""How alike two names must be, of 100, to ask the owner. Higher when there is no address to compare, and
for a new Medicare number in a known home's ZIP code: asking keeps its page back."""


def parse(content: bytes) -> tuple[str, list[dict]]:
    """The listing's date and its nursing homes. Raises ValueError if it isn't what we expect."""
    try:
        reader = csv.DictReader(io.StringIO(content.decode("utf-8-sig"), newline=""), strict=True)
        wanted = {*COLUMNS.values(), "FAC_TYPE_CODE", "DATA_DATE"}
        if missing := wanted - set(reader.fieldnames or ()):
            raise ValueError(f"columns are missing: {', '.join(sorted(missing))}")
        lines = [line for line in reader if line["FAC_TYPE_CODE"] == "SNF"]
    except csv.Error as error:
        raise ValueError(f"not a readable CSV: {error}") from None
    if not lines:
        raise ValueError("no nursing homes in it")
    rows = [
        {ours: (line[theirs] or "").strip() or None for ours, theirs in COLUMNS.items()} for line in lines
    ]
    for column in ("facid", "hcai_id"):
        counts = Counter(row[column] for row in rows if row[column])
        if twice := [value for value, count in counts.items() if count > 1]:
            raise ValueError(f"{column} {twice[0]} is listed twice")
    # A spreadsheet program drops the leading zeros when it saves a CSV.
    for column, length in (("facid", 9), ("ccn", 6), ("hcai_id", 9)):
        if bad := [row[column] for row in rows if row[column] and len(row[column]) != length]:
            raise ValueError(f"{column} {bad[0]} doesn't have {length} characters")
    return datetime.strptime(lines[0]["DATA_DATE"], "%m/%d/%Y").date().isoformat(), rows


def load_listing(db: sqlite3.Connection, release_id: int, content: bytes) -> str:
    """Returns the listing's date, or raises ValueError and changes nothing."""
    data_date, rows = parse(content)
    before = db.execute("SELECT count(*) FROM cdph_listing").fetchone()[0]
    if len(rows) < before * MIN_SHARE:
        raise ValueError(f"only {len(rows)} nursing homes, and the last one had {before}")
    last = db.execute(
        "SELECT max(published_date) FROM source_releases WHERE source = ? AND status = 'loaded'", (SOURCE,)
    ).fetchone()[0]
    if last and data_date < last:
        raise ValueError(f"it is from {data_date}, and we have {last}")
    with db:
        db.execute("DELETE FROM cdph_listing")
        db.executemany(
            f"INSERT INTO cdph_listing ({', '.join(COLUMNS)}, release_id)"
            f" VALUES ({', '.join(f':{name}' for name in COLUMNS)}, {release_id})",
            rows,
        )
        db.execute(
            "UPDATE source_releases SET status = 'superseded' WHERE source = ? AND status = 'loaded'",
            (SOURCE,),
        )
        db.execute(
            "UPDATE source_releases SET status = 'loaded', published_date = ? WHERE id = ?",
            (data_date, release_id),
        )
    return data_date


def update_listing(db: sqlite3.Connection, r2, fetcher: Fetcher) -> JobResult:
    url, headers = URL, {}
    try:
        response = fetcher.get(URL)
        content, headers = response.content, response.headers
    except (FetchError, BlockedURL) as error:
        pages = r2.get_paginator("list_objects_v2").paginate(
            Bucket=snapshot.raw_bucket(), Prefix=f"uploads/{SOURCE}/"
        )
        uploads = [(item["LastModified"], item["Key"]) for page in pages for item in page.get("Contents", [])]
        if not uploads:
            return JobResult(ok=False, message=f"Upload the CDPH listing, it can't be downloaded: {error}")
        key = max(uploads)[1]
        url = f"r2:{key}"
        content = r2.get_object(Bucket=snapshot.raw_bucket(), Key=key)["Body"].read()
    release = snapshot.snapshot(db, r2, SOURCE, content, "csv", url=url, headers=headers)
    try:
        return JobResult(message=f"CDPH listing of {load_listing(db, release.id, content)} loaded.")
    except ValueError as error:
        with db:
            db.execute(
                "UPDATE source_releases SET status = 'failed' WHERE id = ? AND status = 'fetched'",
                (release.id,),
            )
        return JobResult(ok=False, message=f"CDPH listing refused, kept the last good one: {error}")


class Crosswalk:
    """One pass over every home. Run `link()` inside a transaction."""

    def __init__(self, db: sqlite3.Connection, now: str):
        self.db, self.now = db, now
        self.providers = {row["ccn"]: row for row in db.execute("SELECT * FROM cms_providers ORDER BY ccn")}
        self.listing = {row["facid"]: row for row in db.execute("SELECT * FROM cdph_listing ORDER BY facid")}
        self.owner = {
            (row["id_type"], row["id_value"]): row["facility_id"]
            for row in db.execute(
                "SELECT * FROM facility_ids WHERE id_type IN ('cms_ccn', 'cdph_facid', 'hcai_oshpd')"
            )
        }
        self.decisions = {
            row["key"]: row["status"]
            for row in db.execute("SELECT key, status FROM admin_queue WHERE kind = 'crosswalk'")
        }
        self.waiting: set[str] = set()
        self.homes: dict[str, list[sqlite3.Row]] = defaultdict(list)
        """Facility id: its rows on Medicare's list, past and present."""

    def link(self) -> str:
        listed_ccns = defaultdict(list)
        for row in self.listing.values():
            listed_ccns[row["ccn"]].append(row["facid"])
        approved = defaultdict(list)
        for key, status in self.decisions.items():
            ccn, _, target = key.partition(">")
            if status == "approved" and target.startswith("cdph_facid:"):
                approved[ccn].append(target.partition(":")[2])

        new = []
        for ccn, provider in self.providers.items():
            if facility_id := self.owner.get(("cms_ccn", ccn)):
                self.homes[facility_id].append(provider)
            elif _active(provider):  # others may be an old number of a home we have
                new.append(provider)
        # Empty on the first run, so sister homes at one address don't all wait for the owner.
        self.in_zip = defaultdict(list)
        for facility_id, rows in self.homes.items():
            if zip_code := self._best(rows)["zip"]:
                self.in_zip[zip_code].append(facility_id)

        ids = {}
        for ccn in self.providers:
            # Two homes with one CCN: the listing doesn't say which is which.
            facids = listed_ccns[ccn] if len(listed_ccns[ccn]) == 1 else []
            facids = list(dict.fromkeys([*facids, *approved[ccn]]))
            hcai = [self.listing[f]["hcai_id"] for f in facids if f in self.listing]
            ids[ccn] = [("cdph_facid", f) for f in facids] + [("hcai_oshpd", h) for h in hcai if h]
        for provider in new:
            if facility_id := self._find_home(provider, ids[provider["ccn"]]):
                self.homes[facility_id].append(provider)
                self.owner["cms_ccn", provider["ccn"]] = facility_id

        slugs = {row["slug"] for row in self.db.execute("SELECT slug FROM facilities")}
        for facility_id, rows in self.homes.items():
            self._save_facility(facility_id, rows, slugs)
        for facility_id, rows in self.homes.items():
            for provider in rows:
                ended = provider["removed_from_source_at"]
                self._save_id("cms_ccn", provider["ccn"], facility_id, "cms", ended)
                for id_type, value in ids[provider["ccn"]]:
                    self._claim(provider, facility_id, id_type, value)
        self._suggest()

        # No longer in doubt: a newer listing settled it.
        settled = [(k,) for k, status in self.decisions.items() if status == "open" and k not in self.waiting]
        self.db.executemany("DELETE FROM admin_queue WHERE kind = 'crosswalk' AND key = ?", settled)
        no_page = self.db.execute("SELECT count(*) FROM cdph_homes_without_page").fetchone()[0]
        return (
            f"{len(self.homes)} nursing homes. {len(self.waiting)} matches wait in the admin queue.\n"
            f"{no_page} state-licensed homes have no page: see cdph_homes_without_page."
        )

    def _find_home(self, provider: sqlite3.Row, ids: list[tuple[str, str]]) -> str | None:
        """The facility for a Medicare number we haven't seen. None: the owner decides first."""
        ccn = provider["ccn"]
        # A new owner can get a new CCN. The state's id stays.
        for id in ids:
            if id in self.owner:
                return self.owner[id]
        # Reviews point at this id. A rebuilt work database gives the same one, unless the home's CCN
        # changed since. So back the database up.
        own = f"fcc-{hashlib.sha256(f'cms_ccn:{ccn}'.encode()).hexdigest()[:16]}"

        here, similar = [], []
        for facility_id in self.in_zip[provider["zip"]]:
            known = self._best(self.homes[facility_id])
            decision = self.decisions.get(f"{ccn}>facility:{facility_id}")
            if decision == "approved":
                return facility_id
            # The state lists both, so they are two homes.
            if decision == "rejected" or (ids and self._licensed(facility_id)):
                continue
            if _address(provider) and _address(known) == _address(provider):
                here.append(facility_id)
            elif (provider["phone"] and known["phone"] == provider["phone"]) or (
                _alike(known["name"], provider["name"]) >= NEW_NUMBER_NAME
            ):
                similar.append(facility_id)
        if len(here) == 1 and self._closed(here[0], self.homes[here[0]]):
            return here[0]  # one number ended and another began in the same building
        for facility_id in here + similar:
            known = self._best(self.homes[facility_id])
            self._ask(provider, "facility", facility_id, {"ccn": known["ccn"], "name": known["name"]})
        return None if here or similar else own

    def _licensed(self, facility_id: str) -> bool:
        return any(self.owner.get(("cdph_facid", facid)) == facility_id for facid in self.listing)

    def _closed(self, facility_id: str, rows: list[sqlite3.Row]) -> bool:
        """Off Medicare's list, and off the state's."""
        return not any(map(_active, rows)) and not self._licensed(facility_id)

    def _best(self, rows: list[sqlite3.Row]) -> sqlite3.Row:
        """The row that describes the home now."""
        order = ("last_seen_on", "first_seen_on", "ccn")
        return max(rows, key=lambda row: (_active(row), *(row[name] for name in order)))

    def _save_facility(self, facility_id: str, rows: list[sqlite3.Row], slugs: set[str]) -> None:
        home = self._best(rows)
        programs = (home["provider_type"] or "") if _active(home) else ""
        facts = {
            "place_id": self._place_id(home),
            "name": home["name"],
            # Medicare doesn't give a closing date, so closed_on stays empty.
            "status": "closed" if self._closed(facility_id, rows) else "open",
            "capacity": home["beds"],
            "phone": home["phone"],
            "medicare": int("Medicare" in programs),
            "medicaid": int("Medicaid" in programs),
        }
        old = self.db.execute("SELECT * FROM facilities WHERE id = ?", (facility_id,)).fetchone()
        if old and all(old[name] == value for name, value in facts.items()):
            return
        facts |= {"id": facility_id, "data_changed_at": self.now}
        if old:
            columns = ", ".join(f"{name} = :{name}" for name in facts)
            self.db.execute(f"UPDATE facilities SET {columns} WHERE id = :id", facts)
            return
        state = home["state"].lower()
        slug = _slug(f"{home['name']} {home['city'] or ''} {state}")
        if slug in slugs:
            slug = f"{slug}-medicare-{home['ccn'].lower()}"
        slugs.add(slug)
        scope = "ca_full" if state == "ca" else "us_cms"
        facts |= {"kind": "snf", "scope": scope, "state": state, "slug": slug}
        self.db.execute(
            f"INSERT INTO facilities ({', '.join(facts)}) VALUES ({', '.join(f':{name}' for name in facts)})",
            facts,
        )

    def _place_id(self, home: sqlite3.Row) -> int | None:
        if not (address := _address(home)):
            return None
        # Footnote 22: the point is the ZIP code's, not the building's.
        exact = home["lat"] is not None and home["lng"] is not None and home["geocode_fn"] != "22"
        point = (home["lat"], home["lng"], "cms") if exact else (None, None, None)
        if place := self.db.execute("SELECT id FROM places WHERE address_norm = ?", (address,)).fetchone():
            if exact:
                self.db.execute(
                    "UPDATE places SET lat = ?, lng = ?, geocode_source = ? WHERE id = ? AND lat IS NULL",
                    (*point, place["id"]),
                )
            return place["id"]
        return self.db.execute(
            "INSERT INTO places (address_norm, street, city, state, zip, county, lat, lng, geocode_source)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                *(address, home["address"], home["city"], home["state"].lower(), home["zip"]),
                *((home["county"] or "").title() or None, *point),
            ),
        ).lastrowid

    def _save_id(self, id_type: str, value: str, facility_id: str, source: str, valid_to: str | None) -> None:
        self.db.execute(
            "INSERT INTO facility_ids (id_type, id_value, facility_id, valid_to, source)"
            " VALUES (?, ?, ?, ?, ?) ON CONFLICT (id_type, id_value, facility_id)"
            " DO UPDATE SET valid_to = excluded.valid_to, source = excluded.source",
            (id_type, value, facility_id, valid_to, source),
        )
        self.owner[id_type, value] = facility_id

    def _claim(self, provider: sqlite3.Row, facility_id: str, id_type: str, value: str) -> None:
        """Ties a state id to the home, unless another home has it."""
        approved = self.decisions.get(f"{provider['ccn']}>{id_type}:{value}") == "approved"
        holder = self.owner.get((id_type, value), facility_id)
        if holder != facility_id:
            if not approved:
                name = self.db.execute("SELECT name FROM facilities WHERE id = ?", (holder,)).fetchone()[0]
                self._ask(provider, id_type, value, {"now_with": holder, "name": name})
                return
            self.db.execute("DELETE FROM facility_ids WHERE id_type = ? AND id_value = ?", (id_type, value))
        self._save_id(id_type, value, facility_id, "owner" if approved else SOURCE, None)

    def _suggest(self) -> None:
        """For California homes with no CDPH id: the ones that look like theirs, by name and address."""
        have = {facility_id for (id_type, _), facility_id in self.owner.items() if id_type == "cdph_facid"}
        candidates = {facid: dict(row) for facid, row in self.listing.items()}
        # Homes that left the listing still have fines, under a name and a county.
        for row in self.db.execute(
            "SELECT cdph_facid AS facid, facility_name AS name, county FROM cdph_penalties"
            " WHERE facility_type = 'Skilled Nursing Facility' AND replaced_on IS NULL ORDER BY id"
        ):
            candidates.setdefault(row["facid"], dict(row))
        free = [row for facid, row in candidates.items() if ("cdph_facid", facid) not in self.owner]
        for facility_id, rows in self.homes.items():
            home = self._best(rows)
            if home["state"] != "CA" or facility_id in have:
                continue
            for row in free:
                alike = _alike(home["name"], row["name"])
                if row.get("street") and row["zip"]:
                    same_address = normalize_address(row["street"], row["zip"]) == _address(home)
                    match = same_address or (alike >= SAME_ZIP_NAME and row["zip"] == home["zip"])
                else:
                    same_county = (row["county"] or "").upper() == (home["county"] or "").upper()
                    match = alike >= SAME_COUNTY_NAME and same_county
                if match:
                    self._ask(home, "cdph_facid", row["facid"], row | {"name_match": round(alike)})

    def _ask(self, provider: sqlite3.Row, id_type: str, value: str, match: dict) -> None:
        key = f"{provider['ccn']}>{id_type}:{value}"
        if self.decisions.get(key, "open") != "open":
            return
        self.waiting.add(key)
        home = {name: provider[name] for name in ("ccn", "name", "address", "city", "zip", "county", "beds")}
        self.db.execute(
            "INSERT INTO admin_queue (kind, key, payload, created_at) VALUES ('crosswalk', ?, ?, ?)"
            " ON CONFLICT (kind, key) DO UPDATE SET payload = excluded.payload",
            (key, json.dumps({"home": home, "match": match}), self.now),
        )


def _active(provider: sqlite3.Row) -> bool:
    return provider["removed_from_source_at"] is None


def _alike(name: str, other: str) -> float:
    return fuzz.token_sort_ratio(name, other, processor=utils.default_process)


def _address(provider: sqlite3.Row) -> str | None:
    if not provider["address"] or not provider["zip"]:
        return None
    return normalize_address(provider["address"], provider["zip"])


def run(ctx: JobContext, fetcher: Fetcher | None = None, r2=None) -> JobResult:
    """`fetcher` and `r2` are for test fakes."""
    db = workdb.connect()
    try:
        listing = update_listing(db, r2 or snapshot.r2_client(), fetcher or Fetcher())
        # Without any listing, homes would start without their state ids and could be split later.
        if not db.execute("SELECT 1 FROM cdph_listing").fetchone():
            return listing
        with db:
            db.execute("BEGIN IMMEDIATE")
            message = Crosswalk(db, datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")).link()
        return JobResult(ok=listing.ok, message=f"{listing.message}\n{message}")
    finally:
        db.close()
