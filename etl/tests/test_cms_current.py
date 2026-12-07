"""Fixtures are Devonshire Oaks' (555813) rows from two real releases, plus two Westwood (055750) fines."""

import io
import json
import zipfile
from datetime import date
from pathlib import Path

import pytest
import requests

from fcc_etl import workdb
from fcc_etl.cms_loader import FIRE, FOOTNOTES, HEALTH, load_release
from fcc_etl.jobs.cms_current import INDEX, METASTORE, poll

FIXTURES = Path(__file__).parent / "fixtures" / "cms"
OLD, NEW = "2024-06-26", "2026-12-02"
TODAY = date(2026, 12, 7)
HARM = ("555813", "2023-08-01", "F0689", "G", "Health")


def release(day, change=lambda name, text: text):
    """The release's ZIP. `change` edits a file's text, or drops the file by returning None."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for file in sorted((FIXTURES / day).iterdir()):
            if (text := change(file.name, file.read_text())) is not None:
                archive.writestr(f"nursing-homes/{file.name}", text)
                archive.writestr(f"__MACOSX/nursing-homes/._{file.name}", b"\x00\x05\x16\x07")
    return buffer.getvalue()


class CMS:
    """Stands in for data.cms.gov and for R2."""

    def __init__(self, announced, zips):
        self.announced, self.zips = announced, zips
        self.downloads, self.stored = [], []

    def get(self, url):
        response = requests.Response()
        response.status_code = 200
        if url == METASTORE:
            response._content = json.dumps({"released": self.announced}).encode()
        elif url == INDEX:
            items = [{"type": "theme", "date": day, "url": f"/files/{day}.zip"} for day in self.zips]
            items.append({"type": "annual_theme", "date": NEW, "url": "/files/annual.zip"})
            response._content = json.dumps({"data": items}).encode()
        else:
            day = url.removeprefix("https://data.cms.gov/files/").removesuffix(".zip")
            self.downloads.append(day)
            response._content = self.zips[day]
        return response

    def put_object(self, *, Bucket, Key, Body):
        self.stored.append(Body)


@pytest.fixture
def db(tmp_path):
    db = workdb.connect(tmp_path / "fcc.sqlite")
    yield db
    db.close()


def load(db, day, content=None, **options):
    with db:
        id = db.execute(
            "INSERT INTO source_releases (source, url, sha256, bytes, fetched_at, r2_key, status)"
            " VALUES ('cms_archive', '', hex(randomblob(32)), 1, '', '', 'fetched')"
        ).lastrowid
    return load_release(db, id, day, io.BytesIO(content or release(day)), **options)


def seen(db, *key):
    row = db.execute(
        "SELECT first_seen_on, last_seen_on, removed_from_source_at FROM cms_citations"
        " WHERE (ccn, survey_date, tag, scope_severity, survey_type) = (?, ?, ?, ?, ?)",
        key,
    ).fetchone()
    return row and tuple(row)


def test_a_new_release_is_stored_loaded_and_marks_dropped_findings_without_deleting_them(db):
    cms = CMS(OLD, {OLD: release(OLD)})
    assert poll(db, cms, cms, TODAY).ok
    before = db.execute("SELECT count(*) FROM cms_citations").fetchone()[0]
    assert seen(db, *HARM) == (OLD, OLD, None)

    cms.announced, cms.zips[NEW] = NEW, release(NEW)
    result = poll(db, cms, cms, TODAY)
    assert result.ok, result.message
    assert cms.stored == [cms.zips[OLD], cms.zips[NEW]]
    assert seen(db, *HARM) == (OLD, OLD, NEW)
    assert seen(db, "555813", "2023-10-27", "F0812", "F", "Health") == (OLD, NEW, None)
    assert seen(db, "555813", "2026-09-11", "K0293", "F", "Fire Safety") == (NEW, NEW, None)
    ids = db.execute(
        "SELECT first_seen_release_id, last_seen_release_id FROM cms_citations WHERE tag = 'F0812'"
    )
    assert (1, 2) in [tuple(row) for row in ids]
    assert (
        db.execute("SELECT count(*) FROM cms_citations WHERE first_seen_on = ?", (OLD,)).fetchone()[0]
        == before
    )
    labels = db.execute("SELECT release_label, published_date, status FROM source_releases ORDER BY id")
    assert [tuple(row) for row in labels] == [(OLD, "2024-06-01", "loaded"), (NEW, "2026-11-01", "loaded")]

    assert poll(db, cms, cms, TODAY).message == f"Nothing new since {NEW}."
    assert cms.downloads == [OLD, NEW]


def test_loading_an_older_release_later_gives_the_same_history(db, tmp_path):
    load(db, OLD, history_only=True)
    load(db, NEW)
    other = workdb.connect(tmp_path / "other.sqlite")
    load(other, NEW)
    load(other, OLD)
    for table in ("cms_citations", "cms_penalties", "cms_providers"):
        columns = [
            r["name"] for r in db.execute(f"PRAGMA table_info({table})") if "release_id" not in r["name"]
        ]
        query = f"SELECT {', '.join(columns)} FROM {table} ORDER BY 1, 2, 3, 4"
        assert [tuple(r) for r in db.execute(query)] == [tuple(r) for r in other.execute(query)]
    measures = other.execute("SELECT DISTINCT data ->> 'Measure Period' FROM cms_rows").fetchall()
    assert [tuple(row) for row in measures] == [("2025Q3-2026Q2",)]
    other.close()


def test_a_dataset_left_out_of_a_release_removes_nothing(db):
    load(db, OLD)
    loaded = load(db, NEW, release(NEW, lambda name, text: None if "HealthCitations" in name else text))
    assert HEALTH in loaded.missing and FIRE in loaded.rows
    assert seen(db, *HARM) == (OLD, OLD, None)


def test_a_release_without_some_datasets_warns_and_the_next_one_still_loads(db):
    partial = release(OLD, lambda name, text: text if "ProviderInfo" in name else None)
    cms = CMS(OLD, {OLD: partial})
    result = poll(db, cms, cms, TODAY)
    assert result.ok and f"Warning: release {OLD} left out" in result.message and HEALTH in result.message

    cms.announced, cms.zips[NEW] = NEW, release(NEW)
    assert poll(db, cms, cms, TODAY).ok
    assert seen(db, "555813", "2023-10-27", "F0812", "F", "Health") == (NEW, NEW, None)


def test_a_corrected_zip_with_the_same_date_replaces_what_the_first_one_said(db):
    def without(*findings):
        def change(name, text):
            lines = text.splitlines(keepends=True)
            kept = [x for x in lines if not any(day in x and f",{tag}," in x for day, tag in findings)]
            return "".join(kept) if "HealthCitations" in name else text

        return change

    both = ("555813", "2023-10-27", "F0812", "F", "Health")
    only_new = ("555813", "2026-09-11", "F0805", "E", "Health")
    load(db, OLD)
    load(db, NEW)
    assert (seen(db, *both), seen(db, *only_new)) == ((OLD, NEW, None), (NEW, NEW, None))

    load(db, NEW, release(NEW, without(("2023-10-27", "0812"), ("2026-09-11", "0805"))))
    assert (seen(db, *both), seen(db, *only_new)) == ((OLD, OLD, NEW), None)
    assert seen(db, *HARM) == (OLD, OLD, NEW)

    load(db, NEW)
    load(db, OLD, release(OLD, without(("2023-10-27", "0812"))))
    assert seen(db, *both) == (NEW, NEW, None)


def test_a_cut_short_zip_with_the_same_date_changes_nothing(db):
    def rows():
        tables = ("cms_providers", "cms_citations", "cms_penalties", "cms_rows", "cms_loads")
        return [[tuple(row) for row in db.execute(f"SELECT * FROM {table}")] for table in tables]

    def cut(name, text):
        # Health citations load first and lose only one row, which must not be deleted either.
        keep = -1 if "HealthCitations" in name else 2 if "FireSafetyCitations" in name else None
        return "".join(text.splitlines(keepends=True)[:keep])

    load(db, NEW)
    before = rows()
    for options in ({}, {"history_only": True}):
        with pytest.raises(ValueError, match="under half"):
            load(db, NEW, release(NEW, cut), **options)
        assert rows() == before


@pytest.mark.parametrize(
    ("change", "error"),
    [
        (lambda text: "\n".join(text.splitlines()[:5]), "has 4 rows"),
        (lambda text: text.replace("Scope Severity Code", "Severity"), "no column Scope Severity Code"),
    ],
)
def test_a_broken_file_fails_the_job_and_changes_no_findings(db, change, error):
    cms = CMS(OLD, {OLD: release(OLD)})
    poll(db, cms, cms, TODAY)
    broken = release(NEW, lambda name, text: change(text) if "HealthCitations" in name else text)
    cms.announced, cms.zips[NEW] = NEW, broken
    result = poll(db, cms, cms, TODAY)
    assert not result.ok and error in result.message
    assert seen(db, *HARM) == (OLD, OLD, None)

    cms.zips[NEW] = release(NEW)  # CMS fixed it, so the next run takes it
    assert poll(db, cms, cms, TODAY).ok
    assert seen(db, *HARM) == (OLD, OLD, NEW)


def test_location_and_footnotes_are_kept(db):
    load(db, NEW)
    home = db.execute("SELECT lat, lng, overall, turnover, turnover_fn FROM cms_providers").fetchone()
    assert tuple(home) == (37.4645, -122.25, 5, None, "26")
    measure = db.execute(
        "SELECT data FROM cms_rows WHERE ccn = '555813' AND data LIKE '%depressive%'"
    ).fetchone()
    data = json.loads(measure["data"])
    assert data["Footnote for Q1 Measure Score"] == "9" and "Q1 Measure Score" not in data
    assert "too small to report" in FOOTNOTES["9"] and "calculating turnover" in FOOTNOTES["26"]


def test_files_from_2019_load(db):
    text = (
        "PROVNUM,SURVEY_DATE_OUTPUT,SURVEYTYPE,DEFPREF,TAG,TAG_DESC,SCOPE,DEFSTAT,STATDATE,cycle,Standard,Complaint\n"
        "555813,2018-06-13,Health,F,0880,Resident\x92s care,D,Corrected,2018-07-01,1,Y,N\n\n"
    )
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("HealthDeficiencies_Download.csv", text.encode("latin-1"))
    load(db, "2019-01-17", buffer.getvalue(), history_only=True)
    row = db.execute("SELECT tag, scope_severity, description FROM cms_citations").fetchone()
    assert tuple(row) == ("F0880", "D", "Resident’s care")


def test_an_announced_release_without_its_zip_waits_a_week_then_fails(db):
    cms = CMS(OLD, {OLD: release(OLD)})
    poll(db, cms, cms, TODAY)
    cms.announced = NEW
    assert poll(db, cms, cms, date(2026, 12, 9)).ok
    assert not poll(db, cms, cms, date(2026, 12, 10)).ok
    assert cms.downloads == [OLD]
