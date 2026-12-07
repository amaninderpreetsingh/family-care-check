import hashlib
import io
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import openpyxl
import pytest

from fcc_etl import workdb
from fcc_etl.jobs import JobContext, dhcs_alw, hcai

FIXTURES = Path(__file__).parent / "fixtures" / "hcai"
HCAI = json.loads((FIXTURES / "2025.json").read_text())  # cut from the real files
ALW = (FIXTURES / "alw.csv").read_bytes()
DAY_1 = datetime(2026, 12, 1, 9, tzinfo=UTC)
DEVONSHIRE, WESTWOOD, NEGATIVE_HOURS = "206413509", "206431808", "206370736"


def excel(rows):
    book = openpyxl.Workbook()
    for row in rows:
        book.active.append(row)
    book.save(file := io.BytesIO())
    return file.getvalue()


class FakeR2:
    def __init__(self):
        self.files = {}

    def upload(self, source, content, at=DAY_1):
        key = f"uploads/{source}/{at:%Y-%m-%d}/{hashlib.sha256(content).hexdigest()}.bin"
        self.files[key] = (at, content)

    def get_paginator(self, name):
        assert name == "list_objects_v2"
        return self

    def paginate(self, *, Bucket, Prefix):
        assert Bucket == "fcc-raw-local"
        found = [(key, at) for key, (at, _) in self.files.items() if key.startswith(Prefix)]
        # One per page, newest first: the job has to read every page and sort.
        for key, at in sorted(found, key=lambda item: item[1], reverse=True):
            yield {"Contents": [{"Key": key, "LastModified": at}]}

    def get_object(self, *, Bucket, Key):
        return {"Body": io.BytesIO(self.files[Key][1])}


@pytest.fixture
def r2():
    return FakeR2()


@pytest.fixture
def db(tmp_path, monkeypatch):
    monkeypatch.setenv("FCC_WORKDB_PATH", str(tmp_path / "work.sqlite"))
    conn = workdb.connect()
    yield conn
    conn.close()


def run_hcai(r2):
    return hcai.run(JobContext("hcai"), r2)


def run_dhcs(r2, now=DAY_1):
    return dhcs_alw.run(JobContext("dhcs_alw"), r2, now)


def test_selected_file_gives_the_money_signals(db, r2):
    r2.upload("hcai", excel(HCAI["selected"]))
    assert run_hcai(r2).ok
    homes = {row["hcai_id"]: row for row in db.execute("SELECT * FROM hcai_reports")}

    # The numbers in the two example reports.
    assert homes[DEVONSHIRE]["registry_share"] == pytest.approx(0.227, abs=0.0005)
    assert homes[WESTWOOD]["registry_share"] == pytest.approx(0.041, abs=0.0005)
    assert homes[DEVONSHIRE]["nursing_cost_per_day"] == pytest.approx(190, abs=0.5)
    assert homes[WESTWOOD]["nursing_cost_per_day"] == pytest.approx(193, abs=0.5)  # 159 if per DAY_TOTL
    assert homes[DEVONSHIRE]["listed_charge_per_day"] == 700
    assert homes[WESTWOOD]["owed_to_related"] == 8_479_398
    assert (homes[DEVONSHIRE]["related_facilities"], homes[WESTWOOD]["related_facilities"]) == (0, 1)
    assert homes[NEGATIVE_HOURS]["registry_share"] is None


@pytest.mark.parametrize("header_rows", [5, 6])
def test_complete_file_keys_every_home_by_page_column_line(header_rows):
    rows = [tuple(row) for row in HCAI["complete"]]
    if header_rows == 6:
        rows.insert(0, (None,) * len(rows[0]))
    reports = {hcai_id: cells for hcai_id, _, cells in hcai.complete_reports(rows)}
    assert list(reports) == ["206010020", NEGATIVE_HOURS, DEVONSHIRE, WESTWOOD]
    assert reports[WESTWOOD]["P1_C1_L4"] == "WESTWOOD POST-ACUTE"
    assert reports[WESTWOOD]["P10.4_C7_L100"] == 6_085_359


def test_related_party_payments_come_from_page_10_4(db, r2):
    r2.upload("hcai", excel(HCAI["complete"]))
    assert run_hcai(r2).ok
    query = "SELECT party, description, amount FROM hcai_related_payments WHERE hcai_id = ? ORDER BY line"
    assert [tuple(row) for row in db.execute(query, (WESTWOOD,))] == [
        ("LINKS HEALTHCARE GROUP LLC", "MANAGEMENT FEE", 3_081_074),
        ("1601 PETERSEN AVENUE LLC", "LEASE-BUILDING RENT", 2_892_822),
        ("NURSE CARE NOW", "NURSE CARE NOW MARKUP", 70_647),
        ("LINKS ONLINE SUPPORT SERVICES", "LINKS ONLINE SUPPORT MARKUP", 40_816),
    ]
    assert not db.execute(query, (DEVONSHIRE,)).fetchall()


def test_the_newest_good_file_wins_and_a_bad_one_changes_nothing(db, r2):
    first = excel(HCAI["selected"])
    revised = [list(row) for row in HCAI["selected"]]
    revised[2][1] = "REVISED"
    r2.upload("hcai", first)
    r2.upload("hcai", excel(revised), DAY_1 + timedelta(days=1))
    assert run_hcai(r2).ok
    name = "SELECT name FROM hcai_reports WHERE hcai_id = ?"
    assert db.execute(name, (DEVONSHIRE,)).fetchone()[0] == "REVISED"
    assert run_hcai(r2).message == "No new hcai uploads."

    r2.upload("hcai", excel(HCAI["selected"][:2]), DAY_1 + timedelta(days=2))  # 1 home of 3
    r2.upload("hcai", b"<html>\n\nAccess denied</html>", DAY_1 + timedelta(days=3))
    assert not run_hcai(r2).ok
    assert db.execute("SELECT count(*) FROM hcai_reports").fetchone()[0] == 3
    assert db.execute(name, (DEVONSHIRE,)).fetchone()[0] == "REVISED"

    r2.upload("hcai", first, DAY_1 + timedelta(days=4))  # the owner goes back to the first file
    assert run_hcai(r2).ok
    assert db.execute(name, (DEVONSHIRE,)).fetchone()[0] == "DEVONSHIRE OAKS NURSING CENTER"


def test_dhcs_waiver_list(db, r2):
    r2.upload("dhcs", ALW)
    assert run_dhcs(r2).ok
    homes = db.execute(
        "SELECT provider_number, business_name, capacity, city, zip, phone FROM dhcs_alw_homes"
    )
    assert [tuple(row) for row in homes] == [
        ("1477270999", "1ST CARING TRADITIONS", 6, "PALMDALE", "93551", "6614410023"),
        ("1316171846", "218TH STREET HOUSE", 6, "TORRANCE", "90501", "3103377417"),
    ]


def test_alerts_after_45_days_without_a_good_dhcs_list(db, r2):
    assert "ALERT" in run_dhcs(r2).message  # never uploaded
    r2.upload("dhcs", ALW)
    assert run_dhcs(r2, DAY_1 + timedelta(days=45)).ok

    r2.upload("dhcs", b"<html>Access denied</html>", DAY_1 + timedelta(days=40))
    late = run_dhcs(r2, DAY_1 + timedelta(days=46))
    assert not late.ok
    assert "ALERT: no DHCS Assisted Living Waiver list since 2026-12-01" in late.message
