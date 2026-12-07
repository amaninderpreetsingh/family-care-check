"""Uses Devonshire Oaks' (555813) rows from two real releases, in fixtures/cms."""

import io
import json
import zipfile
from pathlib import Path

import pytest
import requests

from fcc_etl import workdb
from fcc_etl.http import FetchError
from fcc_etl.jobs.cms_archive import backfill
from fcc_etl.jobs.cms_current import INDEX

FIXTURES = Path(__file__).parent / "fixtures" / "cms"
OLD, NEW, LATER = "2024-06-26", "2026-12-02", "2027-01-27"
HARM = ("2023-08-01", "F0689", "G")


def release(day, text="no such text", becomes="", files="*"):
    """The release's ZIP, with `text` changed: a new survey date is a newer survey in the old one's place."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for file in sorted((FIXTURES / day).glob(files)):
            archive.writestr(file.name, file.read_text().replace(text, becomes))
    return buffer.getvalue()


class CMS:
    """Stands in for data.cms.gov and for R2. A ZIP that is None can't be downloaded."""

    def __init__(self, zips):
        self.zips, self.log = zips, []

    def get(self, url):
        response = requests.Response()
        response.status_code = 200
        if url == INDEX:
            # Newest first, and one in the odd folder, as CMS has it.
            items = [
                {"type": "theme", "date": day, "url": f"/files/{'unknown-type/' * (day == NEW)}{day}.zip"}
                for day in sorted(self.zips, reverse=True)
            ]
            items.append({"type": "annual_theme", "date": OLD, "url": "/files/annual.zip"})
            response._content = json.dumps({"data": items}).encode()
            return response
        day = url.removeprefix("https://data.cms.gov/files/").removesuffix(".zip")
        assert (day == f"unknown-type/{NEW}") or day in self.zips
        day = day.removeprefix("unknown-type/")
        self.log.append(day)
        if self.zips[day] is None:
            raise FetchError("HTTP 404", 404)
        response._content = self.zips[day]
        return response

    def put_object(self, *, Bucket, Key, Body):
        self.log.append("stored")


@pytest.fixture
def db(tmp_path):
    db = workdb.connect(tmp_path / "fcc.sqlite")
    yield db
    db.close()


def standing(db):
    rows = db.execute(
        "SELECT survey_date, tag, scope_severity, standing FROM cms_findings WHERE ccn = '555813'"
    )
    return {tuple(row)[:3]: row["standing"] for row in rows}


def test_a_harm_finding_that_left_medicares_file_is_kept(db):
    cms = CMS({OLD: release(OLD), NEW: release(NEW)})
    result = backfill(db, cms, cms)
    assert result.ok, result.message
    assert cms.log == [OLD, "stored", NEW, "stored"]

    finding = db.execute(
        "SELECT complaint, last_seen_on, removed_from_source_at, standing FROM cms_findings"
        " WHERE ccn = '555813' AND (survey_date, tag, scope_severity) = (?, ?, ?)",
        HARM,
    ).fetchone()
    assert tuple(finding) == ("Y", OLD, NEW, "aged_out")
    coverage = db.execute(
        "SELECT since, latest FROM cms_coverage WHERE ccn = '555813' AND survey_type = 'Health'"
    )
    assert tuple(coverage.fetchone()) == ("2021-10-15", "2026-09-11")


def test_a_withdrawn_finding_never_comes_back_when_its_survey_gets_old(db):
    # F0623 is from another survey that day. Those leave the file sooner than standard ones, also when the
    # complaint flag (changed to N here) is the same.
    # A standard survey can have both complaint flags (changed to Y for the findings that stayed).
    old = release(OLD, "2024-01-15,1,N,Y,", "2024-01-15,1,N,N,")
    cms = CMS({OLD: old, NEW: release(NEW, ",3,Y,N,", ",3,Y,Y,")})
    assert "cms_audit): 1, 0 of them harm" in backfill(db, cms, cms).message
    kept, withdrawn = ("2023-10-27", "F0812", "F"), ("2023-10-27", "F0837", "F")
    now = standing(db)
    assert [now[f] for f in (kept, withdrawn)] == ["current", "withdrawn"]
    assert now["2023-10-27", "F0623", "D"] == "aged_out"

    cms.zips[LATER] = release(NEW, "2023-10-27", "2026-12-15")
    assert backfill(db, cms, cms).ok
    now = standing(db)
    assert [now[f] for f in (kept, withdrawn, HARM)] == ["aged_out", "withdrawn", "aged_out"]


@pytest.mark.parametrize(
    ("text", "becomes", "expected"),
    [
        ("2023-08-01", "2024-07-01", "withdrawn"),
        ("555813", "999999", "aged_out"),  # the home left Medicare's list, and its findings with it
    ],
)
def test_a_complaint_finding_that_leaves_after_a_year_was_withdrawn_if_the_home_stayed(
    db, text, becomes, expected
):
    homes_only = release(OLD, files="*ProviderInfo*")  # like 2026-08-06
    cms = CMS({OLD: release(OLD), "2024-07-31": homes_only, "2024-08-29": release(OLD, text, becomes)})
    assert backfill(db, cms, cms).ok
    assert standing(db)[HARM] == expected


def test_two_copies_of_a_file_matter_only_if_we_read_it(db):
    def with_files(content, *names):
        buffer = io.BytesIO(content)
        with zipfile.ZipFile(buffer, "a") as archive:
            for name in names:
                archive.writestr(name, "")
        return buffer.getvalue()

    # 2019-08-09 has both of these.
    unread = ("FY_2019_SNF_VBP_Aggregate_Performance.csv", "SNF VBP Aggregate Performance.csv")
    cms = CMS({OLD: with_files(release(OLD), *unread)})
    result = backfill(db, cms, cms)
    assert result.ok, result.message

    cms.zips[NEW] = with_files(release(NEW), "NH_HealthCitations_copy.csv")
    result = backfill(db, cms, cms)
    assert not result.ok and "two files for r5ix-sfxw" in result.message


def test_the_next_run_takes_only_the_zips_that_are_not_done(db):
    cms = CMS({"2024-05-29": b"not a zip", OLD: release(OLD), "2024-07-31": None, NEW: release(NEW)})
    with db:  # cms_current already has the newest
        db.execute(
            "INSERT INTO source_releases"
            " (source, release_label, url, sha256, bytes, fetched_at, r2_key, status)"
            " VALUES ('cms', ?, '', '', 1, '', '', 'loaded')",
            (NEW,),
        )
    result = backfill(db, cms, cms)
    assert not result.ok and "2024-05-29 failed" in result.message and "2024-07-31 failed" in result.message
    assert cms.log == ["2024-05-29", "stored", OLD, "stored", "2024-07-31"]

    # CMS fixed both. The last one has the same bytes as the one before it.
    cms.log, cms.zips["2024-05-29"], cms.zips["2024-07-31"] = (
        [],
        release(OLD, "2021-10-15", "2021-10-14"),
        release(OLD),
    )
    assert backfill(db, cms, cms).ok
    assert cms.log == ["2024-05-29", "stored", "2024-07-31"]

    cms.log = []
    assert backfill(db, cms, cms).ok and cms.log == []
