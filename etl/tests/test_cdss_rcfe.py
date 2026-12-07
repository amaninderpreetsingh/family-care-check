import json
from pathlib import Path

import pytest
import requests

from fcc_etl import workdb
from fcc_etl.jobs import cdss_rcfe

FIXTURES = Path(__file__).parent / "fixtures" / "cdss"
CSV = (FIXTURES / "rcfe.csv").read_text()
HEADER, _, ATRIA_NEW, *_ = CSV.splitlines()


def home(number, street="", **changes):
    """Another license, made from the new Atria one."""
    cells = dict(zip(HEADER[1:-1].split('","'), ATRIA_NEW[1:-1].split('","'), strict=True))
    cells |= {"Facility Number": str(number), "Facility Name": f"HOME {number}"}
    cells |= {"Facility Address": street or f"{number} OAK ST"}
    cells |= {name.replace("_", " "): value for name, value in changes.items()}
    return '"' + '","'.join(cells.values()) + '"'


HOMES = [home(number) for number in range(100000000, 100000040)]


class State:
    """Stands in for the state's website and for R2."""

    def __init__(self):
        self.lines, self.details, self.statuses = [], [], {}

    def get(self, url):
        assert url.startswith("https://www.ccld.dss.ca.gov/")
        response = requests.Response()
        response.status_code = 200
        if "DownloadStateData" in url:
            response.headers["Content-Disposition"] = "filename=ResidentialElderCareFacility12062026.csv"
            response._content = "\n".join(self.lines).encode()
            return response
        license = url.rpartition("/")[2]
        self.details.append(license)
        file = FIXTURES / f"detail_{license}.json"
        status = self.statuses.get(license, "Licensed")
        other = json.dumps({"FacilityDetail": {"FACILITYNUMBER": license, "STATUS": status}})
        response._content = file.read_bytes() if file.exists() else other.encode()
        return response

    def put_object(self, **_):
        pass


@pytest.fixture
def db(tmp_path):
    conn = workdb.connect(tmp_path / "work.sqlite")
    yield conn
    conn.close()


@pytest.fixture
def state():
    return State()


def update(db, state, lines, **options):
    state.lines, state.details = lines, []
    return cdss_rcfe.update(db, state, state, **options)


def links(db):
    rows = db.execute(
        "SELECT evidence ->> 'old_license', evidence ->> 'new_license', changed_on, confirmed_by"
        " FROM license_succession ORDER BY 1, 2"
    )
    return [tuple(row) for row in rows]


def test_the_old_atria_license_is_linked_to_the_new_one(db, state):
    assert update(db, state, CSV.splitlines(), accept_count=True).ok
    assert links(db) == [("415600980", "415601223", "2026-07-24", "auto")]

    rows = db.execute("SELECT slug, status, opened_on, closed_on FROM facilities WHERE name LIKE 'ATRIA%'")
    assert {tuple(row) for row in rows} == {
        ("atria-at-foster-square-foster-city-ca", "open", "2026-07-24", None),
        ("atria-at-foster-square-foster-city-ca-license-415600980", "closed", "2016-12-12", "2026-09-02"),
    }
    release = db.execute("SELECT status, published_date FROM source_releases WHERE source = 'cdss'")
    assert [tuple(row) for row in release] == [("loaded", "2026-12-06")]


@pytest.mark.parametrize(
    ("lines", "reason"),
    [
        ([HEADER, *HOMES[:37]], "37 readable rows"),  # 3 of 40 gone: 7.5%
        ([HEADER.replace("Closed Date", "Closed"), *HOMES], "columns are missing: Closed Date"),
    ],
)
def test_a_wrong_looking_file_changes_nothing(db, state, lines, reason):
    update(db, state, [HEADER, *HOMES], accept_count=True)
    before = [tuple(row) for row in db.execute("SELECT * FROM cdss_rcfe")]

    result = update(db, state, lines)
    assert not result.ok and reason in result.message
    assert [tuple(row) for row in db.execute("SELECT * FROM cdss_rcfe")] == before
    assert state.details == []


def test_only_changed_licenses_are_read_again_and_dropped_ones_are_kept(db, state):
    update(db, state, [HEADER, *HOMES], accept_count=True)
    assert len(state.details) == 40

    changed = home(100000000, Facility_Capacity="99")
    unreadable = home(100000001, Facility_Status="SOMETHING NEW")
    result = update(db, state, [HEADER, changed, unreadable, *HOMES[2:39]])
    assert not result.ok and "100000001" in result.message  # reported, but the rest is loaded
    assert state.details == ["100000000"]

    removed = db.execute("SELECT license FROM cdss_rcfe WHERE removed_from_source_at IS NOT NULL")
    assert [row["license"] for row in removed] == ["100000039"]
    assert db.execute("SELECT count(*) FROM facilities WHERE status = 'open'").fetchone()[0] == 40
    history = db.execute(
        "SELECT data ->> 'Facility Capacity' FROM cdss_rcfe_history WHERE license = '100000000' ORDER BY id"
    )
    assert [row[0] for row in history] == ["216", "99"]


def test_stray_quotes_and_a_broken_complaint_list_do_not_shift_the_counts():
    rows, unreadable = cdss_rcfe.parse(CSV)
    assert unreadable == []
    quotes, short = rows["990000001"], rows["990000002"]
    assert (quotes["Other TypeA"], quotes["Other TypeB"], quotes["Total Allegations"]) == ("5", "16", "38")
    assert len(quotes["complaints"]) == 13
    assert (short["Substantiated Allegations"], short["complaints"]) == ("1", None)


def test_unsure_owner_changes_wait_for_the_owner(db, state):
    def old(number, street, closed="1/1/2026", **changes):
        dates = {"License_First_Date": "1/1/2020", "Closed_Date": closed}
        return home(number, street, Facility_Status="CLOSED", **dates, **changes)

    def new(number, street):
        return home(number, street, License_First_Date="1/1/2026")

    denied = {"Facility_Status": "CLOSED", "License_First_Date": "2/1/2026", "Closed_Date": "2/1/2026"}
    state.statuses["200000013"] = "Application Withdrawn"
    lines = [
        HEADER,
        # Much bigger than before.
        *(old(200000001, "1 ELM STREET", Facility_Capacity="50"), new(200000002, "1 Elm St.")),
        # Two new licenses fit equally well.
        *(old(200000003, "3 ELM ST"), new(200000004, "3 ELM ST"), new(200000005, "3 ELM ST")),
        # Not a new owner: applications the state turned down, seen in the file or only in the detail.
        *(old(200000010, "10 ELM ST"), home(200000011, "10 ELM ST", **denied)),
        *(old(200000012, "12 ELM ST"), new(200000013, "12 ELM ST")),
        # 365 days apart, then 366.
        *(old(200000006, "6 ELM ST", "1/1/2025"), new(200000007, "6 ELM ST")),
        *(old(200000008, "8 ELM ST", "12/31/2024"), new(200000009, "8 ELM ST")),
    ]
    update(db, state, lines, accept_count=True)
    assert links(db) == [
        ("200000001", "200000002", "2026-01-01", None),
        ("200000003", "200000004", "2026-01-01", None),
        ("200000003", "200000005", "2026-01-01", None),
        ("200000006", "200000007", "2026-01-01", "auto"),
    ]

    with db:
        decide = "UPDATE admin_queue SET status = ? WHERE key = ?"
        db.execute(decide, ("approved", "200000003>200000004"))
        db.execute(decide, ("rejected", "200000003>200000005"))
    update(db, state, lines)
    assert [confirmed_by for *_, confirmed_by in links(db)] == [None, "owner", None, "auto"]


def test_a_missing_street_suffix_still_links_but_another_street_never_does(db, state):
    def pair(number, old_street, new_street):
        closed = {"License_First_Date": "1/1/2020", "Closed_Date": "1/1/2026"}
        yield home(number, old_street, Facility_Status="CLOSED", **closed)
        yield home(number + 1, new_street, License_First_Date="1/1/2026")

    lines = [
        HEADER,
        *pair(300000001, "1850 ALICE", "1850 ALICE ST"),
        *pair(300000003, "20 OAK AVENUE", "20 OAK"),
        *pair(300000005, "30 N MAIN", "30 S MAIN ST"),
        *pair(300000007, "40 MAIN", "40 N MAIN ST"),
        *pair(300000009, "50 ELM ST", "50 ELM AVE"),
        # It could be either street.
        *pair(300000011, "60 ELM", "60 ELM ST"),
        home(300000013, "60 ELM AVE"),
    ]
    update(db, state, lines, accept_count=True)
    assert links(db) == [
        ("300000001", "300000002", "2026-01-01", "auto"),
        ("300000003", "300000004", "2026-01-01", "auto"),
    ]
