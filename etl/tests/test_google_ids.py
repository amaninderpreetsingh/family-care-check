import io
import json

import pytest
import requests
from requests.adapters import HTTPAdapter

from fcc_etl import http, workdb
from fcc_etl.http import Fetcher
from fcc_etl.jobs import JobContext, google_ids

# Fields Google bills as Text Search Essentials (IDs Only), and as Place Details Essentials or lower.
# Anything else, like displayName or rating, is a paid tier the owner has not approved.
FREE_SEARCH = {"places.id", "places.name", "places.attributions", "nextPageToken"}
FREE_DETAILS = {"id", "name", "location", "types", "formattedAddress", "addressComponents", "viewport"}

HOME = (37.5000, -122.2000)
NEAR = {"location": {"latitude": 37.5008, "longitude": -122.2}, "types": ["health", "establishment"]}  # 89 m
FAR = {"location": {"latitude": 37.5010, "longitude": -122.2}, "types": ["health", "establishment"]}  # 111 m
BARE_ADDRESS = {"location": {"latitude": 37.5, "longitude": -122.2}, "types": ["street_address"]}


class Google:
    """Stands in for the network, below the real Fetcher and its retries.

    `found` maps a home's name to its (place_id, details). Details can be an HTTP error status.
    """

    def __init__(self):
        self.found, self.requests, self.sent = {}, [], 0

    def send(self, request, **kwargs):
        self.sent += 1
        assert request.url.startswith("https://places.googleapis.com/")
        if request.url.endswith("/robots.txt"):
            answer = 404
        else:
            query = json.loads(request.body) if request.body else None
            self.requests.append((request.url, request.headers["X-Goog-FieldMask"], query))
            if query:
                hit = self.found.get(query["textQuery"].split(",")[0])
                answer = {"places": [{"id": hit[0]}, {"id": "second-result"}]} if hit else {}
            else:
                answer = dict(self.found.values())[request.url.rsplit("/", 1)[1]]
        response = requests.Response()
        response.status_code = answer if isinstance(answer, int) else 200
        response.url, response.request = request.url, request
        response.raw = io.BytesIO(json.dumps(answer).encode())
        return response


@pytest.fixture
def google():
    return Google()


@pytest.fixture
def run(tmp_path, monkeypatch, google):
    monkeypatch.setenv("FCC_WORKDB_PATH", str(tmp_path / "fcc.sqlite"))
    monkeypatch.setenv("GOOGLE_MAPS_SERVER_KEY", "test-key")
    monkeypatch.setattr(HTTPAdapter, "send", google.send)
    monkeypatch.setattr(http.time, "sleep", lambda seconds: None)

    def run(today="2026-12-07"):
        return google_ids.run(JobContext("google_ids"), Fetcher(tmp_path / "hosts"), lambda: today)

    return run


@pytest.fixture
def db(run):
    db = workdb.connect()
    yield db
    db.close()


def add(db, name, status="open"):
    with db:
        place = db.execute(
            "INSERT INTO places (address_norm, street, city, state, zip, lat, lng)"
            " VALUES ('1 OAK ST', '1 Oak St', 'Redwood City', 'CA', '94061', ?, ?)",
            HOME,
        ).lastrowid
        db.execute(
            "INSERT INTO facilities (id, place_id, kind, scope, slug, name, state, status)"
            " VALUES (?, ?, 'snf', 'ca_full', ?, ?, 'CA', ?)",
            (name, place, name, name, status),
        )


def current_ids(db):
    ids = "SELECT facility_id, id_value FROM facility_ids WHERE id_type = 'google_place_id'"
    return dict(map(tuple, db.execute(f"{ids} AND valid_to IS NULL")))


def queue(db):
    sql = "SELECT key, payload, status FROM admin_queue WHERE kind = 'google_place' ORDER BY key"
    return [(key, json.loads(payload), status) for key, payload, status in db.execute(sql)]


def test_attaches_a_near_match_queues_a_far_one_and_ignores_a_bare_address(run, db, google):
    for name in ("Near", "Far", "Address", "Unlisted"):
        add(db, name)
    add(db, "Closed", status="closed")
    google.found = {"Near": ("g1", NEAR), "Far": ("g2", FAR), "Address": ("g3", BARE_ADDRESS)}
    assert run().ok
    assert current_ids(db) == {"Near": "g1"}
    assert queue(db) == [("Far", {"place_id": "g2", "reason": "over_100_m"}, "open")]
    assert dict(map(tuple, db.execute("SELECT facility_id, match_method FROM google_attempts"))) == {
        "Near": "text_ids+distance",
        "Far": None,
        "Address": None,
        "Unlisted": None,
    }
    assert {"textQuery": "Near, 1 Oak St, Redwood City, CA"} in [body for _, _, body in google.requests]

    sent = len(google.requests)
    assert run().ok
    assert len(google.requests) == sent  # nothing is asked twice


def test_only_asks_google_for_free_fields(run, db, google):
    add(db, "Near")
    google.found = {"Near": ("g1", NEAR)}
    run()
    (_, search, _), (_, details, _) = google.requests
    assert set(search.split(",")) <= FREE_SEARCH
    assert set(details.split(",")) <= FREE_DETAILS


def test_stops_at_the_daily_cap_across_runs_and_goes_on_the_next_day(run, db, google, monkeypatch):
    assert google_ids.DAILY_CAP == 300
    monkeypatch.setattr(google_ids, "DAILY_CAP", 3)
    for name in ("A", "B"):
        add(db, name)
        google.found[name] = (f"g-{name}", NEAR)
    for _ in range(2):
        assert run().ok
        assert google.sent == 3  # robots.txt and A's two
    assert current_ids(db) == {"A": "g-A"}
    run("2026-12-08")
    assert current_ids(db) == {"A": "g-A", "B": "g-B"}


def test_retries_count_toward_the_daily_cap(run, db, google, monkeypatch):
    monkeypatch.setattr(google_ids, "DAILY_CAP", 5)
    add(db, "A")
    google.found = {"A": ("g1", 503)}
    result = run()
    assert "cap of 5" in result.message
    assert google.sent == 5  # robots.txt, the search and 3 tries of the details
    assert [tuple(row) for row in db.execute("SELECT * FROM google_requests")] == [("2026-12-07", 5)]


def test_a_home_that_fails_on_3_days_is_skipped_so_the_rest_go_on(run, db, google):
    add(db, "A")
    add(db, "B")
    google.found = {"A": ("g1", 500), "B": ("g2", NEAR)}
    for day in ("2026-12-07", "2026-12-07", "2026-12-08"):
        assert not run(day).ok
        assert current_ids(db) == {}
    assert run("2026-12-09").ok
    assert current_ids(db) == {"B": "g2"}
    failed = "SELECT key, status FROM admin_queue WHERE kind = 'google_lookup_failed'"
    assert [tuple(row) for row in db.execute(failed)] == [("A", "open")]
    asked = len(google.requests)
    run("2026-12-10")
    assert len(google.requests) == asked


def test_a_failed_request_stops_the_job_and_that_home_is_tried_again(run, db, google):
    add(db, "A")
    add(db, "B")
    google.found = {"A": ("g1", 403), "B": ("g2", NEAR)}
    assert not run().ok
    assert len(google.requests) == 2
    google.found["A"] = ("g1", NEAR)
    assert run().ok
    assert current_ids(db) == {"A": "g1", "B": "g2"}


def test_a_renamed_home_drops_the_old_match_until_a_new_one_is_near(run, db, google):
    add(db, "Old")
    google.found = {"Old": ("g1", NEAR), "New": ("g2", FAR)}
    run()
    with db:
        db.execute("UPDATE facilities SET name = 'New'")
    run()
    assert current_ids(db) == {}
    assert queue(db) == [("Old", {"place_id": "g2", "reason": "over_100_m"}, "open")]
    google.found["New"] = ("g1", NEAR)
    run("2027-12-08")  # the yearly refresh
    assert current_ids(db) == {"Old": "g1"}
    assert queue(db) == []
