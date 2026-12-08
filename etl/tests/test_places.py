import io
import zipfile
from types import SimpleNamespace

import pytest

from fcc_etl import workdb
from fcc_etl.http import FetchError
from fcc_etl.jobs import places

FOLDER = "https://www2.census.gov/geo/docs/maps-data/data/gazetteer"


def gazetteer(rows):
    """Like the 2026 file, with its real header and some real places."""
    lines = [
        "USPS|GEOID|GEOIDFQ|ANSICODE|NAME|LSAD|FUNCSTAT|ALAND|AWATER|ALAND_SQMI|AWATER_SQMI|INTPTLAT|INTPTLONG"
    ]
    for state, name, land, lat, lng in [
        ("MI", "Foster City CDP", 99999999, 45.97, -87.75),
        ("CA", "Foster City city", 9808766, 37.56482, -122.250782),
        ("CA", "Fairfax CDP", 2466699, 35.346885, -118.933806),
        ("CA", "Fairfax town", 5770766, 37.988532, -122.595208),
        ("CA", "Spring Valley CDP", 12780930, 39.076053, -122.584512),
        ("CA", "Spring Valley CDP", 19019177, 32.729948, -116.976401),
        ("CA", "San Buenaventura (Ventura) city", 1, 34.27, -119.25),
    ] + [("CA", f"Town {n} CDP", 1, 37.0, -120.0) for n in range(rows)]:
        lines.append(f"{state}|{len(lines)}|x|x|{name}|x|x|{land}|1|1|1|{lat}|{lng}")
    file = io.BytesIO()
    with zipfile.ZipFile(file, "w") as archive:
        archive.writestr("gaz.txt", "\n".join(lines))
    return file.getvalue()


def test_reads_california_places_by_their_everyday_name():
    found = {name: (lat, lng) for _, name, lat, lng in places.parse(gazetteer(1_500))}
    assert len(found) == 1_504
    assert found["Foster City"] == (37.56482, -122.250782)  # not Michigan's
    assert found["Fairfax"] == (37.988532, -122.595208)  # the town, not the CDP
    assert found["Spring Valley"] == (32.729948, -116.976401)  # the bigger one
    assert "Ventura" in found


@pytest.mark.parametrize("bad", [gazetteer(10), b"<html>Sorry</html>"], ids=["short", "not a zip"])
def test_keeps_the_last_good_places_if_the_next_file_is_bad(tmp_path, bad):
    files = {f"{FOLDER}/2026_Gazetteer/2026_Gaz_place_national.zip": gazetteer(1_500)}

    def get(url):
        if url not in files:
            raise FetchError("HTTP 404", 404)
        return SimpleNamespace(content=files[url], headers={})

    db = workdb.connect(tmp_path / "work.sqlite")
    r2 = SimpleNamespace(put_object=lambda **kwargs: None)
    assert places.load(db, r2, SimpleNamespace(get=get), 2027).ok  # 2027 isn't out yet
    files[f"{FOLDER}/2027_Gazetteer/2027_Gaz_place_national.zip"] = bad
    assert not places.load(db, r2, SimpleNamespace(get=get), 2027).ok
    assert db.execute("SELECT count(*) FROM census_places").fetchone()[0] == 1_504
    db.close()


def test_loads_each_places_county_and_keeps_them_if_the_next_file_is_bad(tmp_path):
    # The real header and Foster City's line. The second place is made up.
    lines = ["STATE|STATEFP|PLACEFP|PLACENS|PLACENAME|TYPE|CLASSFP|FUNCSTAT|COUNTIES"]
    lines += ["CA|06|25338|02410534|Foster City city|INCORPORATED PLACE|C1|A|San Mateo County"]
    lines += ["CA|06|99999|x|Two Counties CDP|x|x|x|Kings County~~~Tulare County"]
    short = "\n".join(lines).encode()
    lines += [f"CA|06|{n:05}|x|x|x|x|x|Kern County" for n in range(1_500)]
    files = ["\n".join(lines).encode(), short]
    fetcher = SimpleNamespace(get=lambda url: SimpleNamespace(content=files.pop(0), headers={}))
    db = workdb.connect(tmp_path / "work.sqlite")
    r2 = SimpleNamespace(put_object=lambda **kwargs: None)
    assert places.load_counties(db, r2, fetcher).ok
    assert not places.load_counties(db, r2, fetcher).ok
    found = dict(db.execute("SELECT id, county FROM census_place_county").fetchall())
    assert len(found) == 1_502
    assert (found["0625338"], found["0699999"]) == ("San Mateo", "Kings")
    db.close()
