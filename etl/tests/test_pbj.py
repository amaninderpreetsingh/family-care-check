import csv
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from fcc_etl import workdb
from fcc_etl.http import FetchError
from fcc_etl.jobs import JobContext, pbj

# Every day of April to June 2026 for three real homes, with only the columns the job reads.
with open(Path(__file__).parent / "fixtures" / "pbj" / "2026q2.csv", newline="") as file:
    ROWS = list(csv.DictReader(file))
API = "https://data.cms.gov/data-api/v1/dataset"


def quarter(start, dataset_id, modified):
    api = {"format": "API", "accessURL": f"{API}/{dataset_id}/data"}
    return {
        "title": f"Payroll Based Journal Daily Nurse Staffing : {start}",
        "modified": modified,
        "temporal": [{"startDate": start}],
        "distribution": [
            {"format": "API", "accessURL": f"{API}/moves-every-quarter/data", "description": "latest"},
            {"format": "CSV", "downloadURL": "https://data.cms.gov/all-states.csv"},
            api,
        ],
    }


class CMS:
    """A fake data.cms.gov. `fail_at` is an offset that errors."""

    def __init__(self):
        self.rows, self.modified, self.fail_at, self.urls, self.offsets = ROWS, "2026-10-28", None, [], []

    def get(self, url, params=None):
        self.urls.append(url)
        if url == "https://data.cms.gov/data.json":
            old = quarter("2026-01-01", "q1", "2026-07-29")
            return self.reply({"dataset": [old, quarter("2026-04-01", "q2", self.modified)]})
        assert params["filter[STATE]"] == "CA"
        if url == f"{API}/q2/data/stats":
            return self.reply({"found_rows": len(self.rows), "total_rows": 1_317_134})
        assert url == f"{API}/q2/data"
        offset = params["offset"]
        self.offsets.append(offset)
        if offset == self.fail_at:
            raise FetchError("HTTP 503")
        return self.reply(self.rows[offset : offset + params["size"]])

    @staticmethod
    def reply(data):
        return SimpleNamespace(json=lambda: data, content=json.dumps(data).encode())


@pytest.fixture
def cms(tmp_path, monkeypatch):
    monkeypatch.setenv("FCC_WORKDB_PATH", str(tmp_path / "fcc.sqlite"))
    monkeypatch.setattr(pbj, "PAGE_SIZE", 100)
    monkeypatch.setattr(pbj, "MIN_HOMES", 3)
    return CMS()


def run(cms):
    return pbj.run(JobContext("pbj"), cms, SimpleNamespace(put_object=lambda **kwargs: None))


def query(sql):
    db = workdb.connect()
    try:
        return [tuple(row) for row in db.execute(sql)]
    finally:
        db.close()


def test_matches_the_hours_cms_publishes(cms):
    assert run(cms).ok
    rows = query("SELECT ccn, days, rn, lpn, aide, total, weekend_total, weekend_rn FROM pbj_quarters")
    # From CMS Provider Info. 555718 had 7 days with no residents, 555766 had 31 with no nursing hours.
    assert {ccn: values for ccn, *values in rows} == {
        "555718": pytest.approx([84, 0.59468, 2.02583, 3.19987, 5.82037, 5.09010, 0.49099], abs=1e-5),
        "555766": pytest.approx([91, 1.08222, 1.94370, 2.10889, 5.13480, 4.43771, 1.05389], abs=1e-5),
        "555813": pytest.approx([91, 1.20578, 0.68504, 2.51746, 4.40827, 3.67420, 0.62214], abs=1e-5),
    }
    # Devonshire Oaks: 9.8% in our hand-checked report.
    [(share,)] = query("SELECT contract_share FROM pbj_quarters WHERE ccn = '555813'")
    assert share == pytest.approx(0.098, abs=0.0005)
    assert not any("download-request" in url for url in cms.urls)


def test_a_stopped_run_goes_on_from_its_offset(cms):
    cms.fail_at = 200
    assert not run(cms).ok
    assert query("SELECT count(*) FROM pbj_quarters") == [(0,)]
    cms.fail_at = None
    assert run(cms).ok
    assert cms.offsets == [0, 100, 200, 200]
    assert query("SELECT count(*) FROM pbj_quarters") == [(3,)]
    assert run(cms).ok  # nothing new, so no pages
    assert len(cms.offsets) == 4


def test_a_revision_never_mixes_with_pages_from_before_it(cms):
    cms.fail_at = 200
    run(cms)
    cms.fail_at, cms.modified = None, "2026-11-15"
    assert run(cms).ok
    assert cms.offsets == [0, 100, 200, 0, 100, 200]
    assert query("SELECT release_label, published_date, status FROM source_releases") == [
        ("2026-04-01", "2026-11-15", "loaded")
    ]


@pytest.mark.parametrize(
    ("rows", "problem"),
    [
        (ROWS[:-1] + ROWS[:1], "twice"),
        (ROWS[:182], "only 2 homes"),
        ([ROWS[0] | {"STATE": "NV"}, *ROWS[1:]], "not CA 2026Q2"),
        ([ROWS[0] | {"Hrs_RN": ""}, *ROWS[1:]], "could not convert"),
    ],
    ids=["overlapping pages", "cut short", "filter ignored", "blank hours"],
)
def test_a_surprise_keeps_the_last_good_data_and_starts_over(cms, rows, problem):
    run(cms)
    before = query("SELECT * FROM pbj_quarters")
    cms.rows, cms.modified = rows, "2026-11-15"
    result = run(cms)
    assert not result.ok
    assert problem in result.message
    assert query("SELECT * FROM pbj_quarters") == before
    assert query("SELECT status FROM source_releases ORDER BY id") == [("loaded",), ("failed",)]
    assert query("SELECT count(*) FROM pbj_pages") == [(0,)]
