"""Finds each home's Google place ID, which the Google box needs. Nothing else from Google is stored.

    python -m fcc_etl run google_ids      # daily, until every home has been looked up

Google's text search picks the place from our name and address. We attach it only if it is a business
within 100 m of our own location for the home. We can't compare names: Google only returns them in a
paid tier (Place Details Pro).
"""

import json
import math
import sqlite3
from collections.abc import Callable
from datetime import date, datetime, timedelta
from urllib.parse import quote
from zoneinfo import ZoneInfo

from requests.adapters import HTTPAdapter

from fcc_etl import config, workdb
from fcc_etl.http import Fetcher, FetchError
from fcc_etl.jobs import JobContext, JobResult
from fcc_etl.robots import BlockedURL

HOST = "https://places.googleapis.com/"

# The fields decide the price. Never add one from a Pro or Enterprise tier, like displayName.
SEARCH_FIELDS = "places.id"  # Text Search Essentials (IDs Only): free, no limit
DETAILS_FIELDS = "location,types"  # Place Details Essentials: 10,000 free a month

DAILY_CAP = 300
"""HTTP requests of every kind, retries included, so even a month of nothing but details stays free."""

MAX_METERS = 100
REFRESH_DAYS = 365
MAX_FAILED_DAYS = 3
METHOD = "text_ids+distance"


class CapReached(Exception):
    pass


def _today() -> str:
    return datetime.now(ZoneInfo("America/Los_Angeles")).date().isoformat()


def _meters(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    a = (
        math.sin(math.radians(lat2 - lat1) / 2) ** 2
        + math.cos(math.radians(lat1))
        * math.cos(math.radians(lat2))
        * math.sin(math.radians(lng2 - lng1) / 2) ** 2
    )
    return 2 * 6_371_000 * math.asin(math.sqrt(a))


class CappedAdapter(HTTPAdapter):
    """Counts each request just before it is sent. The Fetcher's retries and robots.txt come through too."""

    def __init__(self, db: sqlite3.Connection, today: Callable[[], str]):
        super().__init__()
        self.db, self.today = db, today

    def send(self, request, **kwargs):
        with self.db:
            counted = self.db.execute(
                "INSERT INTO google_requests VALUES (?, 1)"
                " ON CONFLICT (day) DO UPDATE SET requests = requests + 1 WHERE requests < ?",
                (self.today(), DAILY_CAP),
            ).rowcount
        if not counted:
            raise CapReached
        return super().send(request, **kwargs)


class Places:
    """The two Google calls."""

    def __init__(self, fetcher: Fetcher, key: str):
        self.fetcher, self.key = fetcher, key

    def _call(self, method: str, path: str, fields: str, **kwargs) -> dict:
        headers = {"X-Goog-Api-Key": self.key, "X-Goog-FieldMask": fields}
        return self.fetcher.request(method, f"{HOST}v1/{path}", headers=headers, **kwargs).json()

    def search(self, query: str) -> str | None:
        """The top result's place_id."""
        answer = self._call("POST", "places:searchText", SEARCH_FIELDS, json={"textQuery": query})
        places = answer.get("places")
        return places[0]["id"] if places else None

    def details(self, place_id: str) -> dict:
        return self._call("GET", f"places/{quote(place_id, safe='')}", DETAILS_FIELDS)


def find(places: Places, query: str, lat: float, lng: float) -> tuple[str, str | None]:
    """('matched' or 'queued', place_id), or ('none', None)."""
    place_id = places.search(query)
    if not place_id:
        return "none", None
    try:
        details = places.details(place_id)
    except FetchError as error:
        if error.status != 404:
            raise
        return "none", None  # Google has dropped this place
    # With no listing for the home, Google can return the bare street address. A business that only
    # visits its customers has no location.
    spot = details.get("location")
    if not spot or "establishment" not in details.get("types", []):
        return "none", None
    near = _meters(lat, lng, spot["latitude"], spot["longitude"]) <= MAX_METERS
    return ("matched" if near else "queued"), place_id


def due(db: sqlite3.Connection, today: str) -> list[tuple[str, str, float, float]]:
    """(facility_id, query, lat, lng) to look up: California first, then homes never looked up."""
    rows = db.execute(
        "SELECT f.id, f.name, p.street, p.city, p.state, p.lat, p.lng, a.asked, a.tried_on"
        " FROM facilities f JOIN places p ON p.id = f.place_id"
        " LEFT JOIN google_attempts a ON a.facility_id = f.id"
        " WHERE f.status <> 'closed' AND p.street IS NOT NULL AND p.city IS NOT NULL"
        " AND p.lat IS NOT NULL AND p.lng IS NOT NULL"
        " ORDER BY f.scope <> 'ca_full', a.tried_on, f.id"
    ).fetchall()
    too_old = (date.fromisoformat(today) - timedelta(days=REFRESH_DAYS)).isoformat()
    homes = []
    for row in rows:
        query = f"{row['name']}, {row['street']}, {row['city']}, {row['state']}"
        home = (query, row["lat"], row["lng"])
        if row["asked"] != json.dumps(home) or row["tried_on"] <= too_old:
            homes.append((row["id"], *home))
    return homes


def save(
    db: sqlite3.Connection, facility_id: str, asked: str, result: str, place_id: str | None, today: str
) -> None:
    matched, queued = result == "matched", result == "queued"
    with db:
        db.execute("DELETE FROM google_failures WHERE facility_id = ?", (facility_id,))
        db.execute(
            "DELETE FROM admin_queue WHERE kind = 'google_lookup_failed' AND key = ? AND status = 'open'",
            (facility_id,),
        )
        db.execute(
            "INSERT OR REPLACE INTO google_attempts VALUES (?, ?, ?, ?, ?)",
            (facility_id, asked, result, METHOD if matched else None, today),
        )
        # An older match no longer holds, unless it is the one we just found.
        db.execute(
            "UPDATE facility_ids SET valid_to = ? WHERE facility_id = ? AND id_type = 'google_place_id'"
            " AND source = 'google' AND valid_to IS NULL AND id_value IS NOT ?",
            (today, facility_id, place_id if matched else None),
        )
        if matched:
            db.execute(
                "INSERT INTO facility_ids (id_type, id_value, facility_id, valid_from, source)"
                " VALUES ('google_place_id', ?, ?, ?, 'google')"
                " ON CONFLICT (id_type, id_value, facility_id) DO UPDATE SET valid_to = NULL",
                (place_id, facility_id, today),
            )
        if queued:
            # The owner's answer stands unless Google now suggests another place.
            db.execute(
                "INSERT INTO admin_queue (kind, key, payload, created_at) VALUES ('google_place', ?, ?, ?)"
                " ON CONFLICT (kind, key) DO UPDATE SET payload = excluded.payload, status = 'open',"
                " created_at = excluded.created_at, resolved_at = NULL WHERE payload <> excluded.payload",
                (facility_id, json.dumps({"place_id": place_id, "reason": "over_100_m"}), today),
            )
        else:
            db.execute(
                "DELETE FROM admin_queue WHERE kind = 'google_place' AND key = ? AND status = 'open'",
                (facility_id,),
            )


def save_failure(db: sqlite3.Connection, facility_id: str, asked: str, error: str, today: str) -> bool:
    """True if the home has now failed on 3 days: it is skipped like any answered home, and the owner is told.

    An earlier match stays, because a failed lookup says nothing about it.
    """
    with db:
        db.execute("INSERT OR IGNORE INTO google_failures VALUES (?, ?)", (facility_id, today))
        days = db.execute(
            "SELECT count(*) FROM google_failures WHERE facility_id = ?", (facility_id,)
        ).fetchone()[0]
        if days < MAX_FAILED_DAYS:
            return False
        db.execute("DELETE FROM google_failures WHERE facility_id = ?", (facility_id,))
        db.execute(
            "INSERT OR REPLACE INTO google_attempts VALUES (?, ?, 'skipped', NULL, ?)",
            (facility_id, asked, today),
        )
        db.execute(
            "INSERT INTO admin_queue (kind, key, payload, created_at)"
            " VALUES ('google_lookup_failed', ?, ?, ?)"
            " ON CONFLICT (kind, key) DO UPDATE SET payload = excluded.payload, status = 'open',"
            " created_at = excluded.created_at, resolved_at = NULL",
            (facility_id, json.dumps({"error": error}), today),
        )
    return True


def run(ctx: JobContext, fetcher: Fetcher | None = None, today: Callable[[], str] = _today) -> JobResult:
    """`fetcher` and `today` are for tests."""
    key = config.require("GOOGLE_MAPS_SERVER_KEY")
    db = workdb.connect()
    try:
        fetcher = fetcher or Fetcher()
        fetcher.session.mount(HOST, CappedAdapter(db, today))
        places = Places(fetcher, key)
        homes = due(db, today())
        counts = {"matched": 0, "queued": 0, "none": 0, "skipped": 0}
        ok, ending = True, ""
        for facility_id, *home in homes:
            try:
                result, place_id = find(places, *home)
            except CapReached:
                ending = f" Stopped at today's cap of {DAILY_CAP} requests."
                break
            except (FetchError, BlockedURL) as error:
                if isinstance(error, FetchError) and save_failure(
                    db, facility_id, json.dumps(home), str(error), today()
                ):
                    counts["skipped"] += 1
                    continue
                # Most likely the key or a quota, so the next home would fail too.
                ok, ending = False, f" Stopped: {error}"
                break
            save(db, facility_id, json.dumps(home), result, place_id, today())
            counts[result] += 1
        left = len(homes) - sum(counts.values())
        return JobResult(
            ok,
            f"Google place IDs: {counts['matched']} matched, {counts['queued']} for the owner to check,"
            f" {counts['none']} not on Google,"
            f" {counts['skipped']} skipped after {MAX_FAILED_DAYS} failed days, {left} left.{ending}",
        )
    finally:
        db.close()
