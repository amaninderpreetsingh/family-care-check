from pathlib import Path
from types import SimpleNamespace

import pytest

from fcc_etl import workdb
from fcc_etl.jobs import JobContext, cdph_sea

# Seven real rows from the 2026-12-07 file.
FILE = (Path(__file__).parent / "fixtures" / "cdph" / "details.csv").read_bytes()
APPEALED = "950016248"
FIRST_LINE = FILE.splitlines(keepends=True)[1]


def edit(content, old, new):
    assert content.count(old) == 1
    return content.replace(old, new)


PAID = edit(FILE, b'1/22/2021,"$2,000","$2,000","$2,000"', b'1/22/2021,"$1,300","$2,000",$0')


@pytest.fixture
def load(tmp_path, monkeypatch):
    """Runs the whole job on a file, as if CDPH had sent it."""
    monkeypatch.setenv("FCC_WORKDB_PATH", str(tmp_path / "fcc.sqlite"))
    r2 = SimpleNamespace(put_object=lambda **kwargs: None)

    def load(content):
        fetcher = SimpleNamespace(get=lambda url: SimpleNamespace(content=content, headers={}))
        return cdph_sea.run(JobContext("cdph_sea"), fetcher, r2)

    return load


@pytest.fixture
def query(load):
    db = workdb.connect()
    yield lambda sql, *params: [tuple(row) for row in db.execute(sql, params)]
    db.close()


def test_reads_the_fields_pages_need(load, query):
    assert load(FILE).ok
    fields = "cdph_facid, class_final, issue_date, amount_initial, amount_final, url_pt1, url_pt2, url_pt3"
    assert query(f"SELECT {fields} FROM cdph_penalties WHERE penalty_number = '920016226'") == [
        ("910000006", "B", "2021-01-05", 2000, 2050, "STATE_PENALTY_1424", "citation_number", "920016226")
    ]
    # Leading zeros stay, and ($400) is a negative balance.
    assert query("SELECT count(*) FROM cdph_penalties WHERE cdph_facid = '060000078'") == [(1,)]
    assert query("SELECT balance FROM cdph_penalties WHERE penalty_number = '120016841'") == [(-400,)]


def test_each_change_is_a_new_row_even_back_to_an_old_value(load, query):
    for content in (FILE, FILE, PAID, FILE):
        assert load(content).ok
    history = "SELECT amount_final, balance, replaced_on IS NULL FROM cdph_penalties WHERE penalty_number = ?"
    assert query(f"{history} ORDER BY id", APPEALED) == [(2000, 2000, 0), (1300, 0, 0), (2000, 2000, 1)]
    assert query("SELECT count(*) FROM cdph_penalties") == [(9,)]
    assert query("SELECT status FROM source_releases ORDER BY id") == [("loaded",), ("superseded",)]


def test_a_penalty_gone_from_the_file_is_marked_and_kept(load, query):
    gone = "SELECT penalty_number FROM cdph_penalties WHERE removed_from_source_at IS NOT NULL"
    load(FILE)
    assert load(edit(FILE, FIRST_LINE, b"")).ok
    assert query(gone) == [("810019034",)]
    load(FILE)
    assert query(gone) == []
    assert query("SELECT count(*) FROM cdph_penalties") == [(7,)]


@pytest.mark.parametrize(
    ("content", "problem"),
    [
        (edit(PAID, b"Disposition,DO Responsible", b"DO Responsible,Disposition"), "column layout changed"),
        (edit(PAID, b"Total Balance Due ", b"Total Balance Due ,Notes"), "column layout changed"),
        (b"<!DOCTYPE html><html>Sign in</html>", "column layout changed"),
        (edit(PAID, b"($400)", b"pending"), "not a dollar amount"),
        (PAID + FIRST_LINE, "listed twice"),
        (b"".join(PAID.splitlines(keepends=True)[:6]), "only 5 rows"),
    ],
    ids=["reordered", "added", "web page", "bad value", "duplicate", "cut short"],
)
def test_a_surprise_fails_and_keeps_the_last_good_data(load, query, content, problem):
    load(FILE)
    before = query("SELECT * FROM cdph_penalties")
    result = load(content)
    assert not result.ok
    assert problem in result.message
    assert query("SELECT * FROM cdph_penalties") == before
    assert query("SELECT status FROM source_releases ORDER BY id") == [("loaded",), ("failed",)]
