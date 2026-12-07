"""Owner changes: links a closed assisted living license to the new one at the same address.

A new owner's license can start before the old one is closed on paper (Atria at Foster Square: 40 days
before), so the 365 days count both ways. Sure matches are confirmed by 'auto'. The rest wait in
admin_queue: set an item to 'approved' or 'rejected' and the next run follows it.
"""

import json
import re
import sqlite3
from collections import defaultdict
from datetime import date

MAX_DAYS = 365
SIMILAR_CAPACITY = 0.2

_SHORT = dict(
    pair.split(":")
    for pair in (
        "STREET:ST AVENUE:AVE AV:AVE DRIVE:DR ROAD:RD LANE:LN COURT:CT BOULEVARD:BLVD CIRCLE:CIR PLACE:PL"
        " PARKWAY:PKWY TERRACE:TER TRAIL:TRL HIGHWAY:HWY EXPRESSWAY:EXPY WY:WAY GLEN:GLN"
        " NORTH:N SOUTH:S EAST:E WEST:W NORTHEAST:NE NORTHWEST:NW SOUTHEAST:SE SOUTHWEST:SW"
    ).split()
)
_SUFFIXES = set("ST AVE DR RD LN CT BLVD CIR PL PKWY TER TRL HWY EXPY WAY".split())
_UNIT_WORDS = {"UNIT", "APT", "SUITE", "STE"}  # "LN, B", "LN #B" and "LN UNIT B" are one address


def normalize_address(street: str, zip_code: str) -> str:
    """'707 Thayer Lane', '94404' -> '707 THAYER LN 94404'. The ZIP stands in for the city."""
    words = re.sub(r"[^A-Z0-9]+", " ", re.sub(r"[.']", "", street.upper())).split()
    return " ".join([*(_SHORT.get(word, word) for word in words if word not in _UNIT_WORDS), zip_code[:5]])


def _join_missing_suffixes(places: dict[str, list[sqlite3.Row]]) -> None:
    """Moves the licenses at '1850 ALICE' to '1850 ALICE ST', unless '1850 ALICE AVE' is there too.

    Everything before the suffix must be the same, so N MAIN never joins S MAIN or MAIN.
    """
    full = defaultdict(list)
    for address in places:
        street, _, zip_code = address.rpartition(" ")
        bare, _, last = street.rpartition(" ")
        if last in _SUFFIXES:
            full[f"{bare} {zip_code}"].append(address)
    for bare, addresses in full.items():
        # A number and a name at least, not just "1850".
        if bare in places and len(addresses) == 1 and len(bare.split()) > 2:
            places[addresses[0]] += places.pop(bare)


def link(db: sqlite3.Connection, now: str) -> None:
    """Works out every link again from the licenses we hold. Run it inside a transaction."""
    places = defaultdict(list)
    for row in db.execute(
        "SELECT f.id, f.opened_on, f.closed_on, f.capacity, i.id_value AS license, p.address_norm AS address,"
        " coalesce(c.detail ->> '$.FacilityDetail.STATUS', '') AS state_status"
        " FROM facilities f JOIN places p ON p.id = f.place_id"
        " JOIN facility_ids i ON i.facility_id = f.id AND i.id_type = 'cdss_license'"
        " JOIN cdss_rcfe c ON c.license = i.id_value"
        # "Application Denied" or "Withdrawn": it was never a license, whatever its dates say.
        " WHERE f.opened_on IS NOT NULL AND state_status NOT LIKE 'Application%' ORDER BY i.id_value"
    ):
        places[row["address"]].append(row)
    _join_missing_suffixes(places)

    decisions = {
        row["key"]: row["status"]
        for row in db.execute("SELECT key, status FROM admin_queue WHERE kind = 'succession'")
    }
    links, waiting = set(), set()
    for licenses in places.values():
        for old, new, sure in _matches(licenses):
            key = f"{old['license']}>{new['license']}"
            by = {"approved": "owner", "rejected": None}.get(decisions.get(key), "auto" if sure else None)
            evidence = json.dumps(
                {
                    "address": old["address"],
                    "old_license": old["license"],
                    "new_license": new["license"],
                    "old_closed_on": old["closed_on"],
                    "new_opened_on": new["opened_on"],
                    "old_capacity": old["capacity"],
                    "new_capacity": new["capacity"],
                    "state_status": old["state_status"],
                }
            )
            db.execute(
                "INSERT INTO license_succession (old_facility_id, new_facility_id, changed_on, evidence,"
                " confidence, confirmed_by, confirmed_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
                " ON CONFLICT DO UPDATE SET changed_on = excluded.changed_on, evidence = excluded.evidence,"
                " confidence = excluded.confidence, confirmed_by = excluded.confirmed_by,"
                " confirmed_at = iif(confirmed_by IS excluded.confirmed_by,"
                " confirmed_at, excluded.confirmed_at)",
                (old["id"], new["id"], new["opened_on"], evidence, 0.9 if sure else 0.5, by, by and now),
            )
            links.add((old["id"], new["id"]))
            if not sure:
                waiting.add(key)
                db.execute(
                    "INSERT INTO admin_queue (kind, key, payload, created_at) VALUES ('succession', ?, ?, ?)"
                    " ON CONFLICT DO UPDATE SET payload = excluded.payload",
                    (key, evidence, now),
                )

    # The state corrected a date or an address, so these no longer match. The owner's own links stay.
    stored = db.execute(
        "SELECT old_facility_id, new_facility_id FROM license_succession WHERE confirmed_by IS NOT 'owner'"
    )
    gone = {tuple(row) for row in stored} - links
    db.executemany("DELETE FROM license_succession WHERE old_facility_id = ? AND new_facility_id = ?", gone)
    settled = [(key,) for key, status in decisions.items() if status == "open" and key not in waiting]
    db.executemany("DELETE FROM admin_queue WHERE kind = 'succession' AND key = ?", settled)


def _matches(licenses: list[sqlite3.Row]) -> list[tuple[sqlite3.Row, sqlite3.Row, bool]]:
    """(old, new, sure) at one address. A pair is dropped if both licenses have a closer match.

    So when A became B and B became C within a year, A is not also linked to C.
    """
    distance = {}
    for o, old in enumerate(licenses):
        for n, new in enumerate(licenses):
            if old["closed_on"] and new["opened_on"] > old["opened_on"]:
                days = abs((date.fromisoformat(new["opened_on"]) - date.fromisoformat(old["closed_on"])).days)
                if days <= MAX_DAYS:
                    distance[o, n] = (days, abs((old["capacity"] or 0) - (new["capacity"] or 0)))

    matches = []
    for (o, n), here in distance.items():
        for_old = [there for (o2, n2), there in distance.items() if o2 == o and n2 != n]
        for_new = [there for (o2, n2), there in distance.items() if n2 == n and o2 != o]
        if any(there < here for there in for_old) and any(there < here for there in for_new):
            continue
        old, new = licenses[o], licenses[n]
        capacities = (old["capacity"] or 0, new["capacity"] or 0)
        similar = min(capacities) > 0 and here[1] <= SIMILAR_CAPACITY * max(capacities)
        closest = all(there > here for there in for_old + for_new)
        sure = closest and (similar or "change of ownership" in old["state_status"].lower())
        matches.append((old, new, sure))
    return matches
