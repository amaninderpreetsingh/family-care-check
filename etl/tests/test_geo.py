import csv
import io
import json
import zipfile
from types import SimpleNamespace

import pytest

from fcc_etl import workdb
from fcc_etl.http import FetchError
from fcc_etl.jobs import geocode, zcta

CENSUS = "https://geocoding.geo.census.gov/geocoder/locations/addressbatch"
GAZETTEER = "https://www2.census.gov/geo/docs/maps-data/data/gazetteer"

# Real answers, recorded 2026-12-07: what follows the id and the address we sent.
EXACT = [
    *("Match", "Exact", "3635 JEFFERSON AVE, REDWOOD CITY, CA, 94062"),
    *("-122.252807284039,37.464697492332", "604989770", "L"),
]
OTHER_STREET = [
    *("Match", "Non_Exact", "200 1ST AVE, SAN MATEO, CA, 94401"),
    *("-122.324613004496,37.566603427467", "192377878", "R"),
]
# From the live list on 2026-12-07. The real 700 W Baseline is 1.4 miles away.
OTHER_SIDE = [
    *("Match", "Non_Exact", "715 E BASELINE RD, CLAREMONT, CA, 91711"),
    *("-117.702471423981,34.121647773278", "141732984", "L"),
]


class FakeCensus:
    """Stands in for the Fetcher. `answers`: street -> the rest of its row, or None to leave it out."""

    def __init__(self, answers):
        self.answers, self.batches, self.urls = answers, [], []

    def request(self, method, url, *, files, data, retries):
        assert (method, data, retries) == ("POST", {"benchmark": "Public_AR_Current"}, 0)
        self.urls.append(url)
        sent = list(csv.reader(io.StringIO(files["addressFile"][1].decode())))
        self.batches.append(sent)
        out = io.StringIO()
        for id, *address in sent:
            if answer := self.answers.get(address[0], ["No_Match"]):
                csv.writer(out, quoting=csv.QUOTE_ALL).writerow([id, ", ".join(address), *answer])
        return SimpleNamespace(content=out.getvalue().encode())


@pytest.fixture
def db(tmp_path):
    conn = workdb.connect(tmp_path / "fcc.sqlite")
    yield conn
    conn.close()


def add_place(db, street, zip_code="94062", lat=None, lng=None, source=None):
    with db:
        return db.execute(
            "INSERT INTO places (address_norm, street, city, state, zip, lat, lng, geocode_source)"
            " VALUES (?, ?, 'Redwood City', 'ca', ?, ?, ?, ?)",
            (street, street, zip_code, lat, lng, source),
        ).lastrowid


def location(db, place_id):
    row = db.execute("SELECT lat, lng, geocode_source FROM places WHERE id = ?", (place_id,)).fetchone()
    return tuple(row)


def queue(db):
    rows = db.execute("SELECT key, status, payload FROM admin_queue WHERE kind = 'geocode'")
    return {int(key): (status, json.loads(payload)) for key, status, payload in rows}


def test_locates_sure_matches_and_queues_the_rest(db):
    good = add_place(db, "3635 JEFFERSON AVE")
    unknown = add_place(db, "1 NOWHERE RD")
    tie = add_place(db, "840 WASHINGTON AVE")
    other_street = add_place(db, "200 1ST ST", "94403")
    other_side = add_place(db, "715 WEST BASELINE ROAD", "91711")
    cms = add_place(db, "5 MEDICARE WAY", lat=37.1, lng=-122.1, source="cms")
    census = FakeCensus(
        {
            "3635 JEFFERSON AVE": EXACT,
            "840 WASHINGTON AVE": ["Tie"],
            "200 1ST ST": OTHER_STREET,
            "715 WEST BASELINE ROAD": OTHER_SIDE,
        }
    )

    assert geocode.geocode(db, census).ok
    assert census.urls == [CENSUS]
    assert census.batches[0][0] == [str(good), "3635 JEFFERSON AVE", "Redwood City", "CA", "94062"]
    assert location(db, good) == (37.464697492332, -122.252807284039, "census")
    assert location(db, cms) == (37.1, -122.1, "cms")

    queued = queue(db)
    assert {id: status for id, (status, _) in queued.items()} == {
        unknown: "open",
        tie: "open",
        other_street: "open",
        other_side: "open",
    }
    assert {location(db, id) for id in queued} == {(None, None, None)}
    assert queued[other_street][1]["suggestion"]["address"] == "200 1ST AVE, SAN MATEO, CA, 94401"


def test_asks_again_only_when_an_address_changes(db):
    place = add_place(db, "3635 JEFERSN AV")
    census = FakeCensus({"3635 JEFFERSON AVE": EXACT})
    geocode.geocode(db, census)
    geocode.geocode(db, census)
    assert len(census.batches) == 1

    with db:
        db.execute("UPDATE places SET street = '3635 JEFFERSON AVE'")
    geocode.geocode(db, census)
    assert len(census.batches) == 2
    assert location(db, place)[2] == "census"
    assert queue(db)[place][0] == "approved"


def test_batches_hold_at_most_10000_and_unanswered_rows_stay_waiting(db):
    with db:
        db.executemany(
            "INSERT INTO places (address_norm, street, state) VALUES ('', ?, 'ca')",
            [(f"{n} A ST",) for n in range(10_001)],
        )
    census = FakeCensus({"7 A ST": None})
    result = geocode.geocode(db, census)
    assert not result.ok
    assert "left out 1 " in result.message
    assert max(map(len, census.batches)) <= 10_000
    assert sum(map(len, census.batches)) == 10_001

    geocode.geocode(db, census)
    assert [row[1] for row in census.batches[-1]] == ["7 A ST"]


class SlowCensus(FakeCensus):
    """Fails on every batch that `is_slow` says yes to. `sizes`: the batches it answered."""

    def __init__(self, is_slow, problem="ReadTimeout", status=None):
        super().__init__({})
        self.is_slow, self.error, self.requests = is_slow, (problem, status), 0

    def request(self, method, url, *, files, **kwargs):
        self.requests += 1
        if self.is_slow(files["addressFile"][1].decode().splitlines()):
            raise FetchError(f"{self.error[0]} from {url}", self.error[1])
        return super().request(method, url, files=files, **kwargs)

    @property
    def sizes(self):
        return [len(batch) for batch in self.batches]


def tried(db):
    return [row[0] for row in db.execute("SELECT place_id FROM geocode_attempts ORDER BY place_id")]


@pytest.mark.parametrize(
    "error",
    [("ReadTimeout", None), ("ConnectionError", None), ("SSLError", None), ("HTTP 503", 503)],
    ids=lambda error: error[0],
)
def test_batches_that_fail_are_halved_until_they_work(db, error):
    places = [add_place(db, f"{n} A ST") for n in range(2_000)]
    census = SlowCensus(lambda rows: len(rows) > 250, *error)
    assert geocode.geocode(db, census).ok
    assert census.sizes == [250] * 8
    assert tried(db) == places


def test_skips_the_smallest_batch_that_fails_and_saves_the_rest(db, monkeypatch):
    monkeypatch.setattr(geocode, "BATCH", 100)
    places = [add_place(db, f"{n} A ST") for n in range(300)]
    census = SlowCensus(lambda rows: any(",120 A ST," in row for row in rows))
    result = geocode.geocode(db, census)
    assert not result.ok
    assert f"Skipped 50 addresses (place ids {places[100]} to {places[149]})" in result.message
    assert census.sizes == [100, 50, 100]
    assert tried(db) == places[:100] + places[150:]


def test_stops_at_the_request_cap_when_the_census_is_down(db):
    for n in range(1_000):
        add_place(db, f"{n} A ST")
    census = SlowCensus(lambda rows: True)
    result = geocode.geocode(db, census)
    assert not result.ok
    assert "too many batches failed" in result.message
    assert census.requests == 8
    assert tried(db) == []


def gazetteer(rows):
    """Like the 2026 file, with its real header and 94404 line."""
    lines = ["GEOID|GEOIDFQ|ALAND|AWATER|ALAND_SQMI|AWATER_SQMI|INTPTLAT|INTPTLONG"]
    lines += ["94404|860Z200US94404|11220769|1535831|4.332|0.593|37.553785|-122.275811"]
    lines += [f"{n:05}|x|1|1|1|1|40.0|-100.0" for n in range(rows - 1)]
    file = io.BytesIO()
    with zipfile.ZipFile(file, "w") as archive:
        archive.writestr("gaz.txt", "\n".join(lines))
    return file.getvalue()


def test_reads_the_counties_each_zip_code_touches():
    # Isleton's real land areas, and land outside every ZIP code.
    lines = ["GEOID_ZCTA5_20|NAMELSAD_COUNTY_20|AREALAND_PART", "|Baldwin County|339765765"]
    lines += ["95641|San Joaquin County|3691813", "95641|Sacramento County|105045398"]
    with pytest.raises(ValueError, match="only 1 ZIP"):
        zcta.parse_counties("\n".join(lines).encode())
    lines += [f"{n:05}|Orleans Parish|1" for n in range(30_000)]
    counties = zcta.parse_counties("\n".join(lines).encode())
    assert counties[:2] == [("95641", "San Joaquin", 3691813), ("95641", "Sacramento", 105045398)]
    assert counties[2] == ("00000", "Orleans", 1)


def test_loads_zip_centroids_and_keeps_them_if_the_next_file_is_bad(db):
    files = {f"{GAZETTEER}/2026_Gazetteer/2026_Gaz_zcta_national.zip": gazetteer(30_000)}

    def get(url):
        if url not in files:
            raise FetchError("HTTP 404", 404)
        return SimpleNamespace(content=files[url], headers={})

    r2 = SimpleNamespace(put_object=lambda **kwargs: None)
    assert zcta.load(db, r2, SimpleNamespace(get=get), 2027).ok  # 2027 isn't out yet

    files[f"{GAZETTEER}/2027_Gazetteer/2027_Gaz_zcta_national.zip"] = gazetteer(10)
    assert not zcta.load(db, r2, SimpleNamespace(get=get), 2027).ok
    assert db.execute("SELECT count(*) FROM zcta").fetchone()[0] == 30_000
    row = db.execute("SELECT lat, lng FROM zcta WHERE zip = '94404'").fetchone()
    assert tuple(row) == (37.553785, -122.275811)
