import io
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

from fcc_etl import workdb
from fcc_etl.http import FetchError
from fcc_etl.jobs import JobContext, crosswalk

# Real rows from the listing of 2026-11-30, with the columns we read.
HEADER = "FACID,CCN,FACNAME,FAC_TYPE_CODE,CAPACITY,ADDRESS,CITY,ZIP,COUNTY_NAME,HCAI_ID,DATA_DATE\n"
DEVONSHIRE = (
    "220000053,555813,DEVONSHIRE OAKS NURSING CENTER,SNF,38,3635 JEFFERSON AVE,REDWOOD CITY,94062,"
    "SAN MATEO,206413509,11/30/2026\n"
)
WESTWOOD = (
    "070000096,055750,WESTWOOD POST-ACUTE,SNF,258,1601 PETERSEN AVE,SAN JOSE,95129,SANTA CLARA,206431808,"
    "11/30/2026\n"
)
# The therapy unit inside a nursing home has the home's CCN.
COMMUNITY = (
    "250000043,055409,COMMUNITY CARE AND REHABILITATION CENTER,SNF,162,4070 JURUPA AVE,RIVERSIDE,92506,"
    "RIVERSIDE,206331151,11/30/2026\n"
    "250000745,055409,COMMUNITY CARE AND REHABILITATION CENTER,OPT/SP,,4070 JURUPA AVE,RIVERSIDE,92506,"
    "RIVERSIDE,,11/30/2026\n"
)
LISTING = HEADER + DEVONSHIRE + WESTWOOD + COMMUNITY

DEVONSHIRE_IDS = {("cms_ccn", "555813"), ("cdph_facid", "220000053"), ("hcai_oshpd", "206413509")}
WESTWOOD_IDS = {("cms_ccn", "055750"), ("cdph_facid", "070000096"), ("hcai_oshpd", "206431808")}


@pytest.fixture
def db(tmp_path, monkeypatch):
    monkeypatch.setenv("FCC_WORKDB_PATH", str(tmp_path / "fcc.sqlite"))
    db = workdb.connect()
    with db:
        db.execute(
            "INSERT INTO source_releases (id, source, url, sha256, bytes, fetched_at, r2_key, status)"
            " VALUES (1, 'cms', '', '', 0, '', '', 'loaded')"
        )
    add(db, "555813", "DEVONSHIRE OAKS NURSING CENTER", "3635 JEFFERSON AVENUE", "REDWOOD CITY", "94062")
    add(db, "055750", "WESTWOOD POST ACUTE", "1601 PETERSEN AVENUE", "SAN JOSE", "95129")
    add(db, "055409", "COMMUNITY CARE AND REHABILITATION CENTER", "4070 JURUPA AVE", "RIVERSIDE", "92506")
    yield db
    db.close()


def add(db, ccn, name, address, city, zip_code, state="CA", county=None):
    with db:
        db.execute(
            "INSERT INTO cms_providers (ccn, name, address, city, state, zip, county, provider_type, data,"
            " first_seen_release_id, first_seen_on, last_seen_release_id, last_seen_on)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, 'Medicare and Medicaid', '{}', 1, '2026-12-02', 1, '2026-12-02')",
            (ccn, name, address, city, state, zip_code, county),
        )


def leaves_medicare(db, ccn):
    with db:
        db.execute("UPDATE cms_providers SET removed_from_source_at = '2027-01-27' WHERE ccn = ?", (ccn,))


def decide(db, key, status):
    with db:
        assert db.execute("UPDATE admin_queue SET status = ? WHERE key = ?", (status, key)).rowcount == 1


def run(listing=LISTING, upload=None):
    """Runs the whole job. listing=None: the state's site answers 403."""

    def get(url):
        if listing is None:
            raise FetchError("403", 403)
        return SimpleNamespace(content=listing.encode(), headers={})

    key = "uploads/cdph_listing/2026-12-07/x.csv"
    files = [{"Key": key, "LastModified": datetime(2026, 12, 7, tzinfo=UTC)}] if upload else []
    r2 = SimpleNamespace(
        put_object=lambda **kwargs: None,
        get_paginator=lambda name: SimpleNamespace(paginate=lambda **kwargs: [{"Contents": files}]),
        get_object=lambda **kwargs: {"Body": io.BytesIO(upload.encode())},
    )
    return crosswalk.run(JobContext("crosswalk"), SimpleNamespace(get=get), r2)


def homes(db):
    """Every facility's ids, by its web address."""
    found = {row["slug"]: set() for row in db.execute("SELECT slug FROM facilities")}
    for row in db.execute("SELECT * FROM facility_ids JOIN facilities ON id = facility_id"):
        found[row["slug"]].add((row["id_type"], row["id_value"]))
    return found


def queue(db):
    return [key for (key,) in db.execute("SELECT key FROM admin_queue WHERE status = 'open' ORDER BY key")]


def test_three_agency_ids_are_one_facility(db):
    for _ in range(2):  # a second run changes nothing
        assert run().ok
        assert homes(db) == {
            "devonshire-oaks-nursing-center-redwood-city-ca": DEVONSHIRE_IDS,
            "westwood-post-acute-san-jose-ca": WESTWOOD_IDS,
            "community-care-and-rehabilitation-center-riverside-ca": {
                ("cms_ccn", "055409"),
                ("cdph_facid", "250000043"),
                ("hcai_oshpd", "206331151"),
            },
        }
        assert queue(db) == []


def test_a_new_medicare_number_stays_on_the_same_page(db):
    run()
    # California: the state's id ties the new number to the home, under a new name and street spelling.
    add(db, "555999", "OAKS POST ACUTE", "3635 JEFFERSON AV BLDG A", "REDWOOD CITY", "94062")
    # Elsewhere there is only the address, so the old number must have ended.
    add(db, "295096", "RENO CARE", "961 KUENZLI STREET", "RENO", "89502", "NV")
    run(LISTING.replace("555813", "555999"))
    leaves_medicare(db, "555813")
    leaves_medicare(db, "295096")
    add(db, "295200", "SIERRA POST ACUTE", "961 Kuenzli St", "RENO", "89502", "NV")
    run(LISTING.replace("555813", "555999"))

    found = homes(db)
    assert len(found) == 4
    assert found["devonshire-oaks-nursing-center-redwood-city-ca"] == DEVONSHIRE_IDS | {("cms_ccn", "555999")}
    assert found["reno-care-reno-nv"] == {("cms_ccn", "295096"), ("cms_ccn", "295200")}
    now = "SELECT name, status FROM facilities WHERE slug LIKE '%-reno-nv'"
    assert tuple(db.execute(now).fetchone()) == ("SIERRA POST ACUTE", "open")


@pytest.mark.parametrize(
    ("name", "address", "decision", "pages"),
    [
        ("OAKS POST ACUTE", "3635 JEFFERSON AVE", "approved", 3),
        ("DEVONSHIRE OAKS NURSING CENTER", "3635 JEFFERSON AVE BLDG A", "approved", 3),
        ("DEVONSHIRE OAKS NURSING CENTER", "3635 JEFFERSON AVE BLDG A", "rejected", 4),
    ],
)
def test_a_number_that_may_be_a_known_home_has_no_page_until_the_owner_decides(
    db, name, address, decision, pages
):
    run()
    if "BLDG" in address:  # a respelled address is never enough by itself, even if the old number ended
        leaves_medicare(db, "555813")
    add(db, "555999", name, address, "REDWOOD CITY", "94062")
    run()
    assert len(homes(db)) == 3
    (key,) = queue(db)
    assert key.startswith("555999>facility:fcc-")
    decide(db, key, decision)
    run()
    assert len(homes(db)) == pages
    assert queue(db) == []


def test_a_home_the_listing_does_not_settle_waits_for_the_owner(db):
    # The first is real: it left the listing, and its fines are under its CDPH id.
    add(db, "05A290", "ST. ANNE'S HOME", "300 LAKE STREET", "SAN FRANCISCO", "94118", county="San Francisco")
    add(db, "555217", "PACIFICA HOSPITAL DP SNF", "9449 SAN FERNANDO ROAD", "SUN VALLEY", "91352")
    with db:
        db.execute(
            "INSERT INTO cdph_penalties (penalty_number, cdph_facid, facility_name, facility_type, county,"
            " penalty_type, issue_date, row_hash, first_seen_on, first_seen_release_id, last_seen_release_id)"
            " VALUES ('1', '220000088', 'St. Anne''s Home', 'Skilled Nursing Facility', 'SAN FRANCISCO',"
            " 'Citation - B', '2024-01-01', '', '', 1, 1)"
        )
    pacifica = (
        "930000611,,PACIFICA HOSPITAL D/P SNF,SNF,98,9449 SAN FERNANDO RD,SUN VALLEY,91352,LOS ANGELES,"
        "206190696,11/30/2026\n"
    )
    run(LISTING + pacifica)
    assert queue(db) == ["05A290>cdph_facid:220000088", "555217>cdph_facid:930000611"]
    assert homes(db)["st-annes-home-san-francisco-ca"] == {("cms_ccn", "05A290")}

    decide(db, "05A290>cdph_facid:220000088", "rejected")
    decide(db, "555217>cdph_facid:930000611", "approved")
    run(LISTING + pacifica)
    assert queue(db) == []
    assert homes(db)["st-annes-home-san-francisco-ca"] == {("cms_ccn", "05A290")}
    assert homes(db)["pacifica-hospital-dp-snf-sun-valley-ca"] == {
        ("cms_ccn", "555217"),
        ("cdph_facid", "930000611"),
        ("hcai_oshpd", "206190696"),
    }


def test_an_id_never_moves_to_another_home_by_itself(db):
    run()
    swapped = LISTING.replace("070000096,055750", "070000096,000000").replace("555813", "055750")
    run(swapped)
    assert homes(db)["westwood-post-acute-san-jose-ca"] == WESTWOOD_IDS
    assert queue(db) == ["055750>cdph_facid:220000053", "055750>hcai_oshpd:206413509"]


def test_uses_the_upload_when_the_site_refuses(db):
    assert not run(None).ok
    assert homes(db) == {}
    assert run(None, upload=LISTING).ok
    assert homes(db)["westwood-post-acute-san-jose-ca"] == WESTWOOD_IDS


@pytest.mark.parametrize(
    ("listing", "problem"),
    [
        (LISTING.replace("070000096", "70000096"), "facid 70000096 doesn't have 9 characters"),
        (HEADER + DEVONSHIRE, "only 1 nursing homes"),
    ],
    ids=["lost zero", "cut short"],
)
def test_a_bad_listing_is_refused_and_the_last_good_one_stays(db, listing, problem):
    run()
    before = homes(db)
    result = run(listing)
    assert not result.ok
    assert problem in result.message
    assert db.execute("SELECT count(*) FROM cdph_listing").fetchone()[0] == 3
    assert homes(db) == before
