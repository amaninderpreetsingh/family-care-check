import copy
import hashlib
import json
import sqlite3

import pytest

from fcc_etl import d1, workdb
from fcc_etl.build import index
from fcc_etl.jobs import publish
from fcc_etl.jobs.build_index import build_index

FIXTURES = d1.ROOT / "fixtures" / "pages" / "facilities"
JANIES, ATRIA_OLD, ATRIA_NEW, DEVONSHIRE, WESTWOOD, RENO = (
    json.loads((FIXTURES / f"{name}.json").read_text())
    for name in (
        "janies-home",
        "atria-foster-square-old",
        "atria-foster-square-new",
        "devonshire-oaks",
        "westwood-post-acute",
        "us-cms-example",
    )
)
ALL = [JANIES, ATRIA_OLD, ATRIA_NEW, DEVONSHIRE, WESTWOOD, RENO]
ZCTAS = [
    ("94404", 37.5565, -122.2706),
    ("94062", 37.4227, -122.2965),
    ("94027", 37.4539, -122.2033),  # Atherton: no homes
    ("89501", 39.5259, -119.8130),  # Reno: no homes
    ("95641", 38.1440, -121.6000),  # Isleton: no homes
    ("09001", 50.0, 8.0),  # military mail
]
COUNTIES = [("94027", "San Mateo", 9), ("89501", "Washoe", 9), ("92630", "Orange", 9)]
COUNTIES += [("91321", "Los Angeles", 9)]
COUNTIES += [("95641", "San Joaquin", 3_691_813), ("95641", "Sacramento", 105_045_398)]
COUNTIES += [("91362", "Los Angeles", 3), ("91362", "Ventura", 46), ("91361", "Los Angeles", 17)]
COUNTIES += [("91361", "Ventura", 83), ("92672", "San Diego", 9), ("92672", "Orange", 1)]


def page(base, slug, **where):
    """A copy of a page for another home. `where`: card and address fields, or status."""
    new = copy.deepcopy(base) | {"slug": slug, "facility_id": slug}
    new["status"] = where.pop("status", "open")
    new["card"] |= {"slug": slug} | where
    new["address"] |= where
    return new


@pytest.fixture
def work(tmp_path):
    conn = workdb.connect(tmp_path / "work.sqlite")
    conn.executemany("INSERT INTO zcta VALUES (?, ?, ?)", ZCTAS)
    conn.executemany("INSERT INTO zcta_county VALUES (?, ?, ?)", COUNTIES)
    yield conn
    conn.close()


def save(work, *pages):
    for new in pages:
        text = json.dumps(new)
        work.execute(
            "INSERT OR REPLACE INTO page_outputs (kind, key, json, hash) VALUES ('facility', ?, ?, ?)",
            (new["slug"], text, hashlib.sha256(text.encode()).hexdigest()),
        )
    work.commit()


def outputs(work):
    """Every output, after the same checks that publish runs."""
    found = {}
    for kind, key, text, hash in work.execute("SELECT kind, key, json, hash FROM page_outputs"):
        publish.KINDS[kind].row(key, text, hash)
        found[kind, key] = json.loads(text)
    return found


def slugs(model):
    return [item["slug"] for item in model["items"]]


def test_builds_chunks_cities_and_places_from_the_facility_pages(work):
    save(work, *ALL)
    result = build_index(work)
    assert result.ok, result.message
    built = outputs(work)

    chunk = built["search_chunk", "ca-san-mateo"]
    assert slugs(chunk) == sorted(
        [ATRIA_NEW["slug"], DEVONSHIRE["slug"], JANIES["slug"]]
    )  # no closed license
    assert chunk["county"] == "San Mateo"
    assert chunk["neighbors"] == ["ca-santa-clara"]
    assert built["search_chunk", "nv"]["county"] is None

    city = built["city", "ca/foster-city"]
    assert slugs(city) == sorted([ATRIA_NEW["slug"], JANIES["slug"]])
    assert (city["facility_count"], city["chunk_key"], city["robots"]) == (2, "ca-san-mateo", "index")
    assert city["faq"][0]["a"] == (
        "Medicare doesn’t list any in Foster City. The closest are in Redwood City and San Jose."
    )
    assert "1 of 2 assisted living homes" in city["faq"][1]["a"]
    assert built["city", "nv/reno"]["robots"] == "noindex"  # as its only home

    place = built["place", "city:ca:foster-city"]
    assert (place["norm"], place["label"], place["city_slug"]) == (
        "foster city",
        "Foster City, CA",
        "foster-city",
    )
    home_zip = built["place", "zip:94404"]
    assert (home_zip["label"], home_zip["facility_count"]) == ("94404, Foster City, CA", 2)
    assert (home_zip["lat"], home_zip["lng"]) == (37.5565, -122.2706)
    no_homes = built["place", "zip:94027"]
    assert (no_homes["label"], no_homes["city"]) == ("94027, CA", "Redwood City")
    assert (no_homes["chunk_key"], no_homes["facility_count"]) == ("ca-san-mateo", 0)
    assert built["place", "zip:89501"]["chunk_key"] == "nv"
    assert ("place", "zip:09001") not in built


def test_a_zip_code_gets_its_own_county(work):
    rio = {"city": "Rio Vista", "zip": "94571", "county": "Solano", "lat": 38.16, "lng": -121.69}
    save(work, page(JANIES, "rio", **rio))
    # 91362 in the state's file: a 5 to 4 vote for Ventura that a vote by city would lose.
    for n, (city, county) in enumerate(
        [("Westlake Village", "Los Angeles")] * 4
        + [("Thousand Oaks", "Ventura")] * 4
        + [("Westlake Village", "Ventura")]
    ):
        save(work, page(JANIES, f"oaks-{n}", city=city, county=county, zip="91362"))
    # 91361: one each, so land decides.
    save(work, page(JANIES, "tie-a", city="Westlake Village", county="Los Angeles", zip="91361"))
    save(work, page(JANIES, "tie-b", city="Westlake Village", county="Ventura", zip="91361"))
    save(work, page(JANIES, "clemente", city="San Clemente", county="Orange", zip="92672"))
    assert build_index(work).ok
    built = outputs(work)
    found = {code: built["place", f"zip:{code}"] for code in ("95641", "91362", "91361", "92672")}
    assert {code: (place["county"], place["city"], place["chunk_key"]) for code, place in found.items()} == {
        "95641": ("Sacramento", "Rio Vista", "ca-solano"),  # no homes: the county isn't the closest home's
        "91362": ("Ventura", "Thousand Oaks", "ca-ventura"),
        "91361": ("Ventura", "Westlake Village", "ca-ventura"),
        "92672": ("Orange", "San Clemente", "ca-orange"),  # most of its land is in San Diego County
    }


def test_a_home_filed_under_the_wrong_county_is_searched_by_location_and_reported(work):
    # As in the state's file, December 2026.
    save(work, page(JANIES, "perpetual", city="Lake Forest", zip="92630", county="Mariposa"))
    # Here the ZIP code is the typo: the rest of the city is in the filed county.
    save(work, page(JANIES, "atria", city="San Juan Capistrano", zip="91321", county="Orange"))
    save(work, page(JANIES, "same-city", city="San Juan Capistrano", zip="92675", county="Orange"))
    result = build_index(work)
    assert result.ok
    assert "Check perpetual: filed under Mariposa County, but ZIP code 92630 is in Orange" in result.message
    assert "Check atria: filed under Orange County" in result.message
    built = outputs(work)
    chunk = built["search_chunk", "ca-orange"]
    assert chunk["county"] == "Orange"
    assert {item["slug"]: item["county"] for item in chunk["items"]} == {
        "perpetual": "Mariposa",  # shown as filed
        "atria": "Orange",
        "same-city": "Orange",
    }
    place = built["place", "zip:92630"]
    assert (place["county"], place["chunk_key"]) == ("Mariposa", "ca-orange")


def test_misspelled_cities_join_the_real_one_and_new_typos_make_no_claims(work):
    west = {"zip": "91790", "county": "Los Angeles", "lat": 34.07, "lng": -117.94}
    save(work, page(DEVONSHIRE, "nursing-a", city="West Covina", **west))
    save(work, page(DEVONSHIRE, "nursing-b", city="West Covina", **west))
    save(
        work, page(JANIES, "known", city="W. Covina", **west), page(JANIES, "new", city="West Covnia", **west)
    )
    result = build_index(work)
    assert result.ok and "Is 'west covnia' a misspelling of 'west covina'?" in result.message
    built = outputs(work)
    city = built["city", "ca/west-covina"]
    assert slugs(city) == ["known", "nursing-a", "nursing-b"]
    assert {item["city"] for item in city["items"]} == {"West Covina"}
    assert ("city", "ca/w-covina") not in built
    typo = built["city", "ca/west-covnia"]
    assert (typo["robots"], typo["faq"]) == ("noindex", [])


def test_names_can_be_searched_once_published(work):
    save(work, *ALL)
    assert build_index(work).ok
    pages = sqlite3.connect(":memory:")
    pages.executescript((d1.ROOT / "migrations" / "pages" / "0001_init.sql").read_text())
    for kind, key, text, hash in work.execute("SELECT kind, key, json, hash FROM page_outputs"):
        table, (row, _) = publish.KINDS[kind].table, publish.KINDS[kind].row(key, text, hash)
        marks = ", ".join("?" * len(row))
        pages.execute(f"INSERT INTO {table} ({', '.join(row)}) VALUES ({marks})", list(row.values()))
    found = pages.execute(
        "SELECT p.slug FROM facility_names_fts f JOIN facility_pages p ON p.id = f.rowid"
        " WHERE facility_names_fts MATCH 'janies AND foster'"
    )
    assert found.fetchall() == [(JANIES["slug"],)]


def test_neighbors_are_the_3_with_most_homes_near_and_never_cross_the_california_border(work):
    here = {"lat": 39.0, "lng": -120.0}
    save(work, page(JANIES, "here", county="Placer", **here))
    for county, homes, lat in [
        ("A", 1, 39.1),
        ("B", 3, 39.1),
        ("C", 2, 39.1),
        ("D", 9, 39.3),
        ("E", 9, 40.0),
    ]:
        save(
            work,
            *(
                page(JANIES, f"{county.lower()}-{n}", county=county, lat=lat, lng=-120.0)
                for n in range(homes)
            ),
        )
    save(work, page(RENO, "over-the-border", **here))
    assert build_index(work).ok
    built = outputs(work)
    assert built["search_chunk", "ca-placer"]["neighbors"] == ["ca-b", "ca-c", "ca-a"]
    assert built["search_chunk", "nv"]["neighbors"] == []


def test_a_chunk_over_the_size_limit_stops_the_build(work, monkeypatch):
    save(work, *ALL)
    assert build_index(work).ok
    before = outputs(work)
    save(work, page(JANIES, "one-more"))
    monkeypatch.setattr(index, "MAX_CHUNK_BYTES", 500)
    result = build_index(work)
    assert not result.ok and "over 500" in result.message
    after = outputs(work)
    assert after.pop(("facility", "one-more")) and after == before


def test_a_city_that_loses_its_last_home_is_emptied_not_left_as_it_was(work):
    save(work, *ALL)
    assert build_index(work).ok
    work.execute("UPDATE page_outputs SET published_hash = hash")
    save(work, *(page(JANIES, f"new-{n}", city="Belmont", zip="94002") for n in range(5)))
    save(work, DEVONSHIRE | {"status": "closed"})
    assert build_index(work).ok
    built = outputs(work)
    city = built["city", "ca/redwood-city"]
    assert (city["items"], city["facility_count"], city["robots"]) == ([], 0, "noindex")
    assert built["place", "city:ca:redwood-city"]["city_slug"] is None
    # Only what changed is published again.
    waiting = {
        key for (key,) in work.execute("SELECT key FROM page_outputs WHERE published_hash IS NOT hash")
    }
    assert "ca/redwood-city" in waiting and "nv/reno" not in waiting


def test_keeps_the_last_index_when_many_homes_go_missing(work):
    save(work, *ALL)
    assert build_index(work).ok
    work.execute("DELETE FROM page_outputs WHERE kind = 'facility' AND key <> ?", (JANIES["slug"],))
    assert not build_index(work).ok
    assert len(outputs(work)["search_chunk", "ca-san-mateo"]["items"]) == 3


def test_a_town_without_homes_can_be_searched_and_one_with_homes_keeps_its_own_row(work):
    save(work, *ALL)
    assert build_index(work).ok  # no towns loaded yet
    before = outputs(work)
    assert ("place", "city:ca:atherton") not in before

    towns = [("1", "Atherton", 37.4539, -122.2033), ("2", "Foster City", 37.56482, -122.250782)]
    towns += [("3", "Kensington", 37.4539, -122.2033)]
    work.executemany("INSERT INTO census_places VALUES (?, ?, ?, ?)", towns)
    work.execute("INSERT INTO census_place_county VALUES ('3', 'Contra Costa')")
    assert build_index(work).ok
    after = outputs(work)
    assert after.pop(("place", "city:ca:atherton")) == {
        "key": "city:ca:atherton",
        "kind": "city",
        "norm": "atherton",
        "label": "Atherton, CA",
        "city": "Atherton",
        "city_slug": None,
        "state": "ca",
        "county": "San Mateo",
        "lat": 37.4539,
        "lng": -122.2033,
        "chunk_key": "ca-san-mateo",
        "facility_count": 0,
    }
    # The Census's county, not the closest ZIP code's.
    assert after.pop(("place", "city:ca:kensington"))["county"] == "Contra Costa"
    assert after == before


def test_a_town_stays_when_its_homes_or_its_census_row_go_away(work):
    work.execute("INSERT INTO census_places VALUES ('1', 'Atherton', 37.4539, -122.2033)")
    save(work, *ALL)
    assert build_index(work).ok
    work.execute("DELETE FROM census_places")
    work.execute("INSERT INTO census_places VALUES ('2', 'Foster City', 37.56482, -122.250782)")
    for gone in (JANIES, ATRIA_OLD, ATRIA_NEW):
        work.execute("DELETE FROM page_outputs WHERE kind = 'facility' AND key = ?", (gone["slug"],))
    save(work, *(page(DEVONSHIRE, f"new-{n}") for n in range(3)))
    assert build_index(work).ok
    built = outputs(work)
    for town in ("atherton", "foster-city"):
        place = built["place", f"city:ca:{town}"]
        assert (place["facility_count"], place["city_slug"]) == (0, None)
        assert ("search_chunk", place["chunk_key"]) in built
