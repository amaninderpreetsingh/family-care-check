"""Search chunks, city pages and place lookups, all made from the built facility pages.

Name search needs nothing here: PAGES fills facility_names_fts from facility_pages by trigger.
"""

import gzip
import json
import re
from bisect import bisect_right
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable
from dataclasses import dataclass, replace
from statistics import median

from rapidfuzz import fuzz

from fcc_etl.build.city_names import city_name, normalize
from fcc_etl.build.nearby import MAX_MILES, miles_between

MAX_CHUNK_BYTES = 400_000
"""Gzipped. Phones download these."""
MAX_NEIGHBORS = 3
"""Each one is another Worker request per search, and the Free plan has 100,000 a day."""
NOT_ON_CARDS = {"hcai", "pbj"}
"""Sources that nothing on a search card comes from."""

# The twin of ZIP_STARTS in src/lib/search/geo.ts: each state from its first 3 ZIP digits up to the next
# entry. '--' is military mail.
ZIP_STARTS = (
    "005ny 006pr 008vi 009pr 010ma 028ri 030nh 039me 050vt 055ma 056vt 060ct 070nj 090-- 100ny 150pa 197de"
    " 200dc 201va 202dc 206md 220va 247wv 270nc 290sc 300ga 320fl 340-- 341fl 350al 370tn 386ms 398ga 400ky"
    " 430oh 460in 480mi 500ia 530wi 550mn 569dc 570sd 580nd 590mt 600il 630mo 660ks 680ne 700la 716ar 730ok"
    " 733tx 734ok 750tx 800co 820wy 832id 840ut 850az 870nm 885tx 889nv 900ca 962-- 967hi 969gu 970or 980wa"
    " 995ak"
).split()

Point = tuple[float, float]
Outputs = dict[tuple[str, str], dict]
"""Models by their (kind, key) in page_outputs."""
Counties = dict[str, list[str]]
"""The counties each ZIP code touches, the one with most of its land first."""
Towns = dict[str, tuple[Point, str | None]]
"""California's cities, towns and CDPs by name: the middle, and the county if the Census gives it."""


@dataclass(frozen=True)
class Home:
    """What the index needs from a FacilityPage."""

    card: dict
    state: str
    listed: bool
    """Closed licenses and applications are never listed. They only help to name places."""
    robots: str
    data_changed_at: str
    sources: list[dict]
    point: Point | None
    likely_county: str | None
    """Its ZIP code's county, when a California home's ZIP code doesn't touch the county it is filed under.
    The card keeps the filed one, and the job lists the home for the owner."""
    search_county: str
    """Where searches look for it. See _locate."""

    @property
    def chunk(self) -> str:
        """Key of its search chunk: a county in California, a whole state elsewhere."""
        return f"ca-{_slug(self.search_county)}" if self.state == "ca" else self.state


def read_page(page: dict, counties: Counties) -> Home:
    state = page["state"]
    card = page["card"] | {"city": city_name(state, page["card"]["city"])}
    possible = counties.get(card["zip"][:5])
    doubtful = state == "ca" and possible and _slug(card["county"]) not in map(_slug, possible)
    return Home(
        card=card,
        state=state,
        listed=page["status"] in ("open", "probation"),
        robots=page["robots"],
        data_changed_at=page["data_changed_at"],
        sources=[source for source in page["sources"] if source["id"] not in NOT_ON_CARDS],
        point=None if card["lat"] is None or card["lng"] is None else (card["lat"], card["lng"]),
        likely_county=possible[0] if doubtful else None,
        search_county=card["county"],
    )


def build(homes: list[Home], zctas: dict[str, Point], counties: Counties, towns: Towns) -> Outputs:
    """Raises ValueError if a chunk is too big."""
    homes = _locate(sorted(homes, key=lambda home: home.card["slug"]))
    cities = _cities(homes, zctas)
    # A city made from homes wins over the same town from the Census.
    places = _towns(homes, zctas, counties, towns) | cities | _zips(homes, zctas, counties, cities)
    return _chunks(homes) | places


def _locate(homes: list[Home]) -> list[Home]:
    """Puts a home with a doubtful county where its ZIP code is, so searches near it find it. But if the rest
    of its city is in the filed county, the ZIP code is the typo.
    """
    sure = _group(
        [home for home in homes if home.state == "ca" and not home.likely_county],
        lambda home: normalize(home.card["city"]),
    )
    located = []
    for home in homes:
        if home.likely_county:
            city = sure.get(normalize(home.card["city"]))
            county = _most_common(other.card["county"] for other in city) if city else None
            if county != home.card["county"]:
                home = replace(home, search_county=home.likely_county)
        located.append(home)
    return located


def misspelled(homes: list[Home]) -> dict[str, str]:
    """California cities that look like a typo of a more common one in the same ZIP code, and that one.
    We have every place there, so a wrong name would make a page that says there are no nursing homes.
    """
    homes = [home for home in homes if home.state == "ca"]
    counts = Counter(normalize(home.card["city"]) for home in homes)
    found = {}
    for group in _group(homes, lambda home: home.card["zip"][:5]).values():
        names = {normalize(home.card["city"]) for home in group}
        for name in names:
            for other in names:
                if counts[name] < counts[other] and fuzz.ratio(name, other) >= 85:
                    found[name] = other
    return found


def retire(kind: str, model: dict) -> dict:
    """A city, chunk or place we no longer build. Publishing never deletes, so it stays, without homes."""
    if kind == "search_chunk":
        return model | {"neighbors": [], "items": []}
    if kind == "city":
        return model | {"facility_count": 0, "robots": "noindex", "items": [], "faq": []}
    return model | {"facility_count": 0, "city_slug": None}


# Search chunks ---------------------------------------------------------------


def _chunks(homes: list[Home]) -> Outputs:
    neighbors = _neighbors([home for home in homes if home.listed])
    outputs = {}
    for key, group in _group(homes, lambda home: home.chunk).items():
        state = group[0].state
        chunk = {
            "v": 1,
            "key": key,
            "state": state,
            "county": _most_common(home.search_county for home in group) if state == "ca" else None,
            "neighbors": neighbors.get(key, []),
            "items": [home.card for home in group if home.listed],
            "sources": _sources(group),
        }
        text = json.dumps(chunk, ensure_ascii=False, separators=(",", ":"))  # as publish stores it
        if (size := len(gzip.compress(text.encode(), mtime=0))) > MAX_CHUNK_BYTES:
            raise ValueError(f"search chunk {key} is {size:,} bytes gzipped, over {MAX_CHUNK_BYTES:,}")
        outputs["search_chunk", key] = chunk
    return outputs


def _neighbors(homes: list[Home]) -> dict[str, list[str]]:
    """The chunks a search from each chunk would miss most: those with the most homes within 15 miles of
    its own homes, then within 30, the widest search. California and other states never mix.
    """
    # Counted in squares of 0.1 degrees, about 6 miles, because there are too many pairs of homes.
    squares: dict[tuple[int, int], Counter[str]] = defaultdict(Counter)
    for home in homes:
        if home.point:
            squares[round(home.point[0] * 10), round(home.point[1] * 10)][home.chunk] += 1

    pairs: dict[str, dict[str, list[int]]] = defaultdict(lambda: defaultdict(lambda: [0, 0]))
    for (lat, lng), own in squares.items():
        # 30 miles is under 0.5 degrees north, and under 1.2 degrees east up to Alaska.
        for other_lat in range(lat - 5, lat + 6):
            for other_lng in range(lng - 12, lng + 13):
                others = squares.get((other_lat, other_lng))
                if not others or (own.keys() == others.keys() and len(own) == 1):
                    continue
                miles = miles_between(lat / 10, lng / 10, other_lat / 10, other_lng / 10)
                if miles > 30:
                    continue
                for a, count in own.items():
                    for b, other_count in others.items():
                        if a != b and a.startswith("ca-") == b.startswith("ca-"):
                            pairs[a][b][0] += count * other_count * (miles <= 15)
                            pairs[a][b][1] += count * other_count
    return {
        key: sorted(found, key=lambda other: (-found[other][0], -found[other][1], other))[:MAX_NEIGHBORS]
        for key, found in pairs.items()
    }


# Cities ----------------------------------------------------------------------


def _cities(homes: list[Home], zctas: dict[str, Point]) -> Outputs:
    nursing_homes = [home for home in homes if home.listed and home.point and home.card["kind"] == "snf"]
    doubtful = misspelled(homes)
    outputs = {}
    for (state, norm), group in _group(
        homes, lambda home: (home.state, normalize(home.card["city"]))
    ).items():
        # Towns in one state can share a name. The one with most homes gives the county and the map point.
        chunk, county = _most_common((home.chunk, home.card["county"]) for home in group)
        point = _middle([home for home in group if home.card["county"] == county], zctas)
        if not norm or not point:
            continue
        listed = [home for home in group if home.listed]
        slug, name = norm.replace(" ", "-"), _most_common(home.card["city"] for home in group)
        both = {
            "state": state,
            "county": county,
            "lat": point[0],
            "lng": point[1],
            "chunk_key": chunk,
            "facility_count": len(listed),
        }
        sure = state != "ca" or norm not in doubtful
        if listed:
            closest = _closest(point, nursing_homes) if state == "ca" else []
            sources = _sources(listed + closest[:1])
            outputs["city", f"{state}/{slug}"] = both | {
                "v": 1,
                "slug": slug,
                "name": name,
                "robots": "index" if sure and any(home.robots == "index" for home in listed) else "noindex",
                "data_changed_at": max(home.data_changed_at for home in group),
                "items": [home.card for home in listed],
                "faq": _faq(name, state, [home.card for home in listed], closest, sources) if sure else [],
                "sources": sources,
            }
        outputs["place", f"city:{state}:{slug}"] = both | {
            "key": f"city:{state}:{slug}",
            "kind": "city",
            "norm": norm,
            "label": f"{name}, {state.upper()}",
            "city": name,
            "city_slug": slug if listed else None,
        }
    return outputs


def _towns(homes: list[Home], zctas: dict[str, Point], counties: Counties, towns: Towns) -> Outputs:
    """A place for each California town, so one without homes can be searched too."""
    listed = [home for home in homes if home.state == "ca" and home.listed and home.point]
    codes = [code for code in sorted(zctas.keys() & counties.keys()) if _zip_state(code) == "ca"]
    if not listed or not codes:
        return {}
    outputs = {}
    for town, (point, county) in towns.items():
        name = city_name("ca", town)
        if not county:
            # The closest ZIP code's. Wrong for about 1 town in 25, so only when there is nothing better.
            county = counties[min(codes, key=lambda code: miles_between(*point, *zctas[code]))][0]
        key = f"city:ca:{_slug(name)}"
        outputs["place", key] = {
            "key": key,
            "kind": "city",
            "norm": normalize(name),
            "label": f"{name}, CA",
            "city": name,
            "city_slug": None,
            "state": "ca",
            "county": county,
            "lat": point[0],
            "lng": point[1],
            "chunk_key": min(listed, key=lambda home: miles_between(*point, *home.point)).chunk,
            "facility_count": 0,
        }
    return outputs


def _closest(point: Point, homes: list[Home]) -> list[Home]:
    """Homes near a point, closest first."""
    # Cheap test first. A degree is about 69 miles.
    near = [home for home in homes if abs(home.point[0] - point[0]) * 69 <= MAX_MILES]
    miles = [(miles_between(*point, *home.point), home.card["slug"], home) for home in near]
    return [home for away, _, home in sorted(miles, key=lambda m: m[:2]) if away <= MAX_MILES]


def _faq(name: str, state: str, cards: list[dict], closest: list[Home], sources: list[dict]) -> list[dict]:
    as_of = {source["id"]: source["as_of"] for source in sources}
    faq = []

    def add(source: str, q: str, a: str) -> None:
        if source in as_of:
            faq.append({"q": q, "a": a, "source_ids": [source], "as_of": as_of[source]})

    nursing = sum(card["kind"] == "snf" for card in cards)
    if state == "ca":
        # A few homes are licensed by the state but not in Medicare's list, and we don't have those.
        if nursing:
            answer = f"Yes. Medicare lists {nursing}."
        else:
            answer = f"Medicare doesn’t list any in {name}."
            towns = list(dict.fromkeys(home.card["city"] for home in closest))[:3]
            if towns:
                answer += f" The closest {'are' if len(towns) > 1 else 'is'} in {_and(towns)}."
        add("cms", f"Are there nursing homes in {name}?", answer)
    assisted = [card for card in cards if card["kind"] == "rcfe"]
    if small := sum(card["capacity"] is not None and card["capacity"] <= 6 for card in assisted):
        add(
            "cdss",
            "What is a 6-bed home?",
            "A small assisted living home, usually an ordinary house, licensed by California for up to 6"
            f" residents. Small homes in {name}: {small} of {len(assisted)} assisted living homes. The state"
            " calls all assisted living homes RCFEs (Residential Care Facilities for the Elderly).",
        )
    if nursing:
        add(
            "cms",
            "Why don’t nursing homes have a score?",
            "We don’t score nursing homes yet. We show Medicare’s own overall star rating, which is"
            " Medicare’s opinion, not ours.",
        )
    return faq


def _and(words: list[str]) -> str:
    return " and ".join(filter(None, [", ".join(words[:-1]), words[-1]]))


# ZIP codes -------------------------------------------------------------------


def _zips(homes: list[Home], zctas: dict[str, Point], counties: Counties, cities: Outputs) -> Outputs:
    """Every ZIP code area, and the ZIP codes of homes that have no area of their own."""
    by_zip = _group(homes, lambda home: home.card["zip"][:5])
    by_state = _group([home for home in homes if home.point], lambda home: home.state)
    outputs = {}
    for code in sorted(zctas.keys() | by_zip.keys()):
        if not re.fullmatch("[0-9]{5}", code):
            continue
        group = by_zip.get(code, [])
        point = zctas.get(code) or _middle(group, zctas)
        if not point:
            continue
        if group:
            state, county = _zip_county(group, counties.get(code, []))
            there = [home for home in group if (home.state, home.card["county"]) == (state, county)]
            chunk, city = there[0].chunk, _most_common(home.card["city"] for home in there)
            label = f"{code}, {city}, {state.upper()}"
        else:
            # No home here, so the closest one in the state gives the city to search near. Never the county:
            # the planner tells families what their own county offers.
            state = _zip_state(code)
            if state not in by_state or code not in counties:
                continue
            closest = min(by_state[state], key=lambda home: miles_between(*point, *home.point))
            chunk, county, city = closest.chunk, counties[code][0], closest.card["city"]
            label = f"{code}, {state.upper()}"
        place = cities.get(("place", f"city:{state}:{_slug(city)}"))
        outputs["place", f"zip:{code}"] = {
            "key": f"zip:{code}",
            "kind": "zip",
            "norm": code,
            "label": label,
            "city": city,
            "city_slug": place and place["city_slug"],
            "state": state,
            "county": county,
            "lat": point[0],
            "lng": point[1],
            "chunk_key": chunk,
            "facility_count": sum(home.listed for home in group),
        }
    return outputs


def _zip_state(code: str) -> str:
    return ZIP_STARTS[max(bisect_right(ZIP_STARTS, code[:3] + "~") - 1, 0)][3:]


def _zip_county(homes: list[Home], by_land: list[str]) -> tuple[str, str]:
    """The state and county most of a ZIP code's homes are in. On a tie, the county with more of its land.
    Not land alone: most of San Clemente's 92672 is an empty part of San Diego County.
    """
    counts = Counter((home.state, home.card["county"]) for home in homes)
    rank = {county: n for n, county in enumerate(by_land)}
    return min(counts, key=lambda place: (-counts[place], rank.get(place[1], len(rank)), place))


# Shared ----------------------------------------------------------------------


def _slug(text: str) -> str:
    return normalize(text).replace(" ", "-")


def _group[K](homes: Iterable[Home], key: Callable[[Home], K]) -> dict[K, list[Home]]:
    groups = defaultdict(list)
    for home in homes:
        groups[key(home)].append(home)
    return dict(groups)


def _most_common[T](values: Iterable[T]) -> T:
    """The first in order on a tie, so a rebuild gives the same answer."""
    counts = Counter(values)
    return min(counts, key=lambda value: (-counts[value], value))


def _middle(homes: list[Home], zctas: dict[str, Point]) -> Point | None:
    """Where most of these homes are. Homes without a location count as the middle of their ZIP code."""
    points = [home.point for home in homes if home.point]
    points = points or [zctas[code] for home in homes if (code := home.card["zip"][:5]) in zctas]
    if not points:
        return None
    return round(median(lat for lat, _ in points), 5), round(median(lng for _, lng in points), 5)


def _sources(homes: list[Home]) -> list[dict]:
    """Each source once, as its newest version."""
    newest: dict[str, dict] = {}
    for source in (source for home in homes for source in home.sources):
        known = newest.get(source["id"])
        if not known or (source["as_of"], source["fetched_at"]) > (known["as_of"], known["fetched_at"]):
            newest[source["id"]] = source
    return [newest[id] for id in sorted(newest)]
