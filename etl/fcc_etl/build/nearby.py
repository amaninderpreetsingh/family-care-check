"""The 3 closest similar places, for "Nearby alternatives"."""

from collections.abc import Iterable
from dataclasses import dataclass
from math import asin, cos, radians, sin, sqrt

MAX_MILES = 50
"""Farther than this isn't nearby, so a remote home can get fewer than 3."""


@dataclass(frozen=True)
class Candidate:
    card: dict
    """A SearchIndexEntry of a place that is open. Leave closed licenses out."""
    source_ids: list[str]
    """Where its headline, stars and score come from. The page's sources[] must list them too."""
    as_of: str


def miles_between(a_lat: float, a_lng: float, b_lat: float, b_lng: float) -> float:
    """Straight-line miles. The twin of milesBetween in src/lib/score/fit.ts."""
    h = (
        sin(radians(b_lat - a_lat) / 2) ** 2
        + cos(radians(a_lat)) * cos(radians(b_lat)) * sin(radians(b_lng - a_lng) / 2) ** 2
    )
    return 2 * 3958.8 * asin(min(1, sqrt(h)))


def nearest(card: dict, candidates: Iterable[Candidate]) -> list[dict]:
    """The page contract's nearby[]: same kind, closest first, at most 3."""
    if card["lat"] is None or card["lng"] is None:
        return []
    found = []
    for candidate in candidates:
        other = candidate.card
        if other["kind"] != card["kind"] or other["slug"] == card["slug"]:
            continue
        if other["lat"] is None or other["lng"] is None:
            continue
        # Cheap test first, because this runs for every pair of homes. A degree is about 69 miles.
        if abs(other["lat"] - card["lat"]) * 69 > MAX_MILES:
            continue
        miles = miles_between(card["lat"], card["lng"], other["lat"], other["lng"])
        if miles <= MAX_MILES:
            found.append((miles, other["slug"], candidate))
    found.sort(key=lambda f: f[:2])
    return [_place(miles, candidate) for miles, _, candidate in found[:3]]


def _place(miles: float, candidate: Candidate) -> dict:
    card = candidate.card
    what, comma, size = card["type_line"].partition(", ")
    return {
        "slug": card["slug"],
        "name": card["name"],
        "type_line": f"{what} in {card['city']}{comma}{size}",
        "distance_mi": round(miles, 1),
        "headline": card["headline"],
        "quality": card["quality"],
        "stars": card["stars"],
        "source_ids": candidate.source_ids,
        "as_of": candidate.as_of,
    }
