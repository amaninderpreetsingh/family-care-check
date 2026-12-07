"""Devonshire Oaks (555813) comes from real files: two Medicare releases and its 2025 state money report."""

import io
import json
import zipfile
from datetime import date
from pathlib import Path

import pytest

from fcc_etl import workdb
from fcc_etl.build import snf
from fcc_etl.cms_loader import load_release
from fcc_etl.jobs import build_snf as job
from fcc_etl.jobs import hcai, publish
from fcc_etl.jobs.build_snf import build_snf

FIXTURES = Path(__file__).parent / "fixtures"
OLD, NEW = "2024-06-26", "2026-12-02"
TODAY = date(2026, 12, 7)
DEVONSHIRE, RENO = "devonshire-oaks-nursing-center-redwood-city-ca", "reno-care-reno-nv"


def add(db, table, **row):
    marks = ", ".join("?" * len(row))
    return db.execute(f"INSERT INTO {table} ({', '.join(row)}) VALUES ({marks})", [*row.values()]).lastrowid


def release(db, source, published=None):
    text = dict(url="", sha256=f"{source}{published}", bytes=1, r2_key="", status="loaded")
    day = "2026-12-03T18:55:00+00:00"
    return add(db, "source_releases", source=source, published_date=published, fetched_at=day, **text)


def facility(db, id, slug, state, **ids):
    scope = "ca_full" if state == "ca" else "us_cms"
    add(db, "facilities", id=id, kind="snf", scope=scope, slug=slug, name=id, state=state, status="open")
    for id_type, value in ids.items():
        add(db, "facility_ids", id_type=id_type, id_value=value, facility_id=id, source="test")


def fine(db, number, **changes):
    row = dict(
        penalty_number=number,
        cdph_facid="220000053",
        facility_name="DEVONSHIRE OAKS",
        facility_type="Skilled Nursing Facility",
        penalty_type="AP - 3.2 NHPPD",
        class_final="DHPPD: 2 - 11 Days",
        issue_date="2026-01-14",
        violation_from="2022-03-31",
        violation_to="2022-06-30",
        disposition="Closed",
        amount_final=25000,
        balance=0,
        url_pt1="ASPEN_STATE_2567",
        url_pt2="EventID",
        url_pt3="0MBK11",
        row_hash=number,
        first_seen_on="2026-12-03",
    )
    cdph = db.execute("SELECT id FROM source_releases WHERE source = 'cdph'").fetchone()[0]
    add(db, "cdph_penalties", **row | changes, first_seen_release_id=cdph, last_seen_release_id=cdph)


@pytest.fixture
def db(tmp_path, monkeypatch):
    monkeypatch.setenv("FCC_US_INDEX_STATES", "")
    db = workdb.connect(tmp_path / "fcc.sqlite")
    for day in (OLD, NEW):
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            for file in (FIXTURES / "cms" / day).iterdir():
                archive.writestr(file.name, file.read_text())
        with db:
            id = release(db, "cms", day)
        load_release(db, id, day, buffer)
    selected = json.loads((FIXTURES / "hcai" / "2025.json").read_text())["selected"]
    with db:
        for row in selected[1:]:
            report = hcai.selected_report(dict(zip(selected[0], row, strict=False)))
            money = db.execute("SELECT id FROM source_releases WHERE source = 'hcai'").fetchone()
            id = money[0] if money else release(db, "hcai", "2025-12-31")
            add(db, "hcai_reports", **report, year=2025, release_id=id)
        release(db, "cdph")
        ids = dict(cms_ccn="555813", cdph_facid="220000053", hcai_oshpd="206413509")
        facility(db, "fcc-devonshire", DEVONSHIRE, "ca", **ids)
        fine(db, "810022969")

        # The same Medicare record, for a home in Nevada.
        columns = [c[1] for c in db.execute("PRAGMA table_info(cms_providers)")]
        copied = ", ".join(
            {"ccn": "'295096'", "name": "'RENO CARE'", "city": "'RENO'", "state": "'NV'"}.get(c, c)
            for c in columns
        )
        db.execute(f"INSERT INTO cms_providers SELECT {copied} FROM cms_providers WHERE ccn = '555813'")
        facility(db, "fcc-reno", RENO, "nv", cms_ccn="295096")
    yield db
    db.close()


def build(db, today=TODAY):
    """The pages, each through the checks publish runs."""
    result = build_snf(db, today)
    assert result.ok, result.message
    return pages(db)


def pages(db):
    rows = db.execute("SELECT key, json, hash FROM page_outputs WHERE kind = 'facility'").fetchall()
    for row in rows:
        publish.KINDS["facility"].row(*row)
    return {row["key"]: json.loads(row["json"]) for row in rows}


def test_california_page_has_the_federal_state_and_money_record(db):
    page = build(db)[DEVONSHIRE]
    assert (page["scope"], page["robots"], page["name"]) == (
        "ca_full",
        "index",
        "Devonshire Oaks Nursing Center",
    )
    # Gone from Medicare's current file. We keep it.
    [harm] = [
        i for i in page["record"]["inspections"] if i["date"] == "2023-08-01" and i["type"] == "federal"
    ]
    assert (harm["source_id"], harm["as_of"], harm["complaint"]) == ("cms_archive", OLD, True)
    assert [(f["tag"], f["severity"], f["in_current_source"]) for f in harm["findings"]] == [
        ("F0689", "G", False)
    ]
    assert page["card"]["headline"] == "Resident harmed (Aug 2023)"
    assert page["card"]["flags"]["non_ambulatory"] is None

    [state] = page["record"]["fines"]
    assert (state["amount"], state["status"], state["class"]) == (25000, "paid", None)
    assert (
        state["reason"] == "Too few nursing hours (2 to 11 days). Period checked: 31 March to 30 June 2022."
    )
    assert state["narrative_url"].endswith("/CalHealthFind/Pages/ASPEN_STATE_2567.aspx?EventID=0MBK11")

    money = {row["label"]: row["display"] for row in page["record"]["money"]["rows"]}
    assert (money["Spent on nursing care"], money["Listed self-pay charge"]) == ("$190", "$700")
    assert page["cost"]["listed_charge"]["amount"] == 700
    assert {p["label"]: p["percent"] for p in page["record"]["money"]["payer_mix"]}["Medi-Cal"] == 82
    dates = {s["id"]: (s["as_of"], s["expected_days"]) for s in page["sources"]}
    assert dates == {
        "cms": ("2026-11-01", 45),
        "cms_archive": (OLD, None),
        "cdph": ("2026-12-03", 21),
        "hcai": ("2025-12-31", 730),
    }


def test_other_states_have_medicare_only_and_stay_out_of_search_until_opened(db, monkeypatch):
    page = build(db)[RENO]
    assert (page["scope"], page["robots"]) == ("us_cms", "noindex")
    assert page["record"]["money"] is None and page["concern"]["regulator"] == "state"
    assert {s["id"] for s in page["sources"]} == {c["source"] for c in page["coverage"]} == {"cms"}
    assert page["card"]["headline"] == "No federal fines"  # never "no fines": we don't have the state's

    monkeypatch.setenv("FCC_US_INDEX_STATES", "or, NV")
    assert build(db)[RENO]["robots"] == "index"

    monkeypatch.setattr(job, "MIN_SHARE", 0)  # half of our two homes
    with db:  # it closes
        db.execute("UPDATE cms_providers SET removed_from_source_at = '2027-01-27' WHERE ccn = '295096'")
        db.execute("UPDATE facilities SET status = 'closed' WHERE id = 'fcc-reno'")
    page = build(db)[RENO]
    assert (page["robots"], page["card"]["headline"], page["stars"]) == ("noindex", "License closed", None)


def test_withdrawn_findings_are_never_shown_and_redated_ones_count_once(db):
    columns = [c[1] for c in db.execute("PRAGMA table_info(cms_citations)")]

    def copy_fire(where="true", **changes):
        db.execute(
            f"INSERT INTO cms_citations SELECT {', '.join(changes.get(c, c) for c in columns)} FROM"
            f" cms_citations WHERE survey_type = 'Fire Safety' AND survey_date = '2023-10-30' AND {where}"
        )

    with db:
        # Medicare now lists the fire inspection of 30 October under 2 November, without one of its findings.
        first = "(SELECT min(tag) FROM cms_citations WHERE survey_date = '2023-10-30')"
        listed = dict(last_seen_on=f"'{NEW}'", removed_from_source_at="NULL")
        copy_fire(f"tag > {first}", survey_date="'2023-11-02'", **listed)
        # Gone, though Medicare still lists older ones.
        copy_fire(survey_date="'2024-12-10'", scope_severity="'L'")
        # An infection-control check days before a full inspection with the same finding is not that one.
        check = dict(standard="'N'", complaint="'N'", infection_control="'Y'", survey_date="'2023-10-20'")
        gone = dict(last_seen_on=f"'{OLD}'", removed_from_source_at=f"'{NEW}'")
        copied = ", ".join((check | gone).get(c, c) for c in columns)
        db.execute(
            f"INSERT INTO cms_citations SELECT {copied} FROM cms_citations"
            " WHERE ccn = '555813' AND survey_date = '2023-10-27' AND tag = 'F0812'"
        )
        # Nor is a check the new date of a full inspection that got too old.
        full = gone | dict(survey_date="'2022-06-01'", scope_severity="'G'")
        for changes in (full, check | dict(survey_date="'2022-06-10'")):
            copied = ", ".join(changes.get(c, c) for c in columns)
            db.execute(
                f"INSERT INTO cms_citations SELECT {copied} FROM cms_citations"
                " WHERE ccn = '555813' AND survey_date = '2023-10-27' AND tag = 'F0812'"
            )
        # It left the file while the rest of its inspection stayed.
        db.execute(
            "UPDATE cms_citations SET last_seen_on = ?, removed_from_source_at = ?"
            " WHERE ccn = '555813' AND survey_date = '2026-09-11' AND tag = 'F0805'",
            (OLD, NEW),
        )
        # All its findings left, but Medicare still lists the inspection.
        survey = {"Survey Date": "2023-08-01", "Type of Survey": "Health Complaint", "Survey Cycle": "3"}
        add(db, "cms_rows", dataset="svdt-c123", ccn="555813", release_id=2, data=json.dumps(survey))
    page = build(db)[DEVONSHIRE]
    tags = {(i["date"], f["tag"]) for i in page["record"]["inspections"] for f in i["findings"]}
    assert {(day, "F0812") for day in ("2026-09-11", "2023-10-20", "2022-06-01", "2022-06-10")} <= tags
    assert not tags & {("2026-09-11", "F0805"), ("2023-08-01", "F0689")}
    fire = {i["date"] for i in page["record"]["inspections"] if i["type"] == "fire"}
    assert "2023-11-02" in fire and not fire & {"2023-10-30", "2024-12-10"}


def test_state_reports_show_only_text_that_passed_the_checks(db):
    sentences = [{"id": f"s{n}", "text": f"Sentence {n}."} for n in (1, 2)]
    with db:
        document = add(
            db,
            "source_documents",
            facility_id="fcc-devonshire",
            kind="chf_2567",
            source_key="0MBK11",
            source_url=f"{snf.CAL_HEALTH_FIND}ASPEN_STATE_2567.aspx?EventID=0MBK11",
            fetched_at="2026-12-04T10:00:00+00:00",
            text_sha256="x",
            text_body="",
            sentences=json.dumps(sentences),
        )
        made = dict(prompt_version="v1", model="m", created_at="", status="passed")
        summary = add(db, "summaries", document_id=document, text_sha256="x", **made)
        for n, check in ((1, "passed"), (2, "failed")):
            text = f"Plain {n}."
            item = add(
                db, "summary_items", summary_id=summary, ordinal=n, plain_text=text, **{'"check"': check}
            )
            quote = dict(sentence_id=f"s{n}", quote_text=f"Sentence {n}.")
            add(db, "summary_quotes", summary_item_id=item, **quote)
        page = dict(page="ASPEN_STATE_2567", report="0MBK11", penalty_row=1, checked_at="")
        add(db, "chf_pages", **page, status="read", document_id=document)
        # A newer text that the state took back.
        columns = [c[1] for c in db.execute("PRAGMA table_info(source_documents)")]
        copied = ", ".join({"id": "NULL", "text_sha256": "'y'"}.get(c, c) for c in columns)
        db.execute(f"INSERT INTO source_documents SELECT {copied} FROM source_documents")
    [report] = [i for i in build(db)[DEVONSHIRE]["record"]["inspections"] if i["type"] == "state"]
    [finding] = report["findings"]
    assert (report["source_id"], finding["plain"], finding["source_sentences"]) == (
        "chf",
        "Plain 1.",
        sentences[:1],
    )
    # With the sentences, this keeps an item hidden after a new summary.
    assert finding["source_url"] == f"{snf.CAL_HEALTH_FIND}ASPEN_STATE_2567.aspx?EventID=0MBK11"

    with db:
        db.execute("UPDATE chf_pages SET status = 'no PDF online'")
    assert "Plain 1." not in json.dumps(build(db)[DEVONSHIRE])


def test_state_fines_count_only_what_still_stands(db):
    citation = dict(penalty_type="Citation - A", category="Patient Care", issue_date="2026-05-20")
    with db:
        fine(db, "warning", class_final="DHPPD: 1 Day (No Penalty)", amount_final=0)
        fine(db, "dropped", **citation, class_final="Drop > Deficiency")
        fine(db, "replaced", replaced_on="2026-12-01")
        fine(db, "withdrawn", removed_from_source_at="2026-12-01")
        fine(db, "aged-out", issue_date="2021-02-01", removed_from_source_at="2026-03-01")
        appeal = dict(disposition="Open", balance=60000, appeal_received_date="2026-06-08")
        fine(db, "appealed", **citation | appeal, class_final="A Trebled", amount_final=60000)
    page = build(db)[DEVONSHIRE]
    fines = {f["id"]: (f["class"], f["amount"], f["status"]) for f in page["record"]["fines"]}
    assert fines == {
        "appealed": ("A", 60000, "appealed"),
        "810022969": (None, 25000, "paid"),
        "aged-out": (None, 25000, "paid"),
    }
    assert page["card"]["headline"] == "$60,000 state fine, appealed (May 2026)"


def test_a_home_without_a_state_id_is_never_called_free_of_state_fines(db):
    with db:
        db.execute("DELETE FROM facility_ids WHERE id_type = 'cdph_facid'")
    page = build(db)[DEVONSHIRE]
    assert "cdph" not in {c["source"] for c in page["coverage"]}
    assert "state-fines" not in {t["id"] for t in page["tiles"]}
    assert "We don’t have its state fines." in next(
        f["a"] for f in page["faq"] if f["q"] == "Has it been fined?"
    )


def test_absurd_money_figures_are_left_out(db):
    with db:
        db.execute("UPDATE hcai_reports SET listed_charge_per_day = 13763, operating_margin_pct = -1526")
        payment = dict(hcai_id="206413509", period_end="2025-12-31", year=2025, release_id=1)
        for line, amount in ((30, 900_000), (31, -200_000)):
            add(db, "hcai_related_payments", **payment, line=line, amount=amount)
    page = build(db)[DEVONSHIRE]
    labels = {row["label"] for row in page["record"]["money"]["rows"]}
    assert "Spent on nursing care" in labels
    assert not labels & {"Listed self-pay charge", "Profit from care", "Paid to companies tied to its owners"}
    assert page["cost"]["kind"] == "not_public"


def test_a_page_that_fails_stays_as_it_was_and_a_rebuild_without_news_writes_nothing(db, monkeypatch):
    before = build(db)
    with db:  # a new date, and nothing else
        db.execute(
            "UPDATE source_releases SET fetched_at = '2026-12-10T18:55:00+00:00' WHERE source = 'cdph'"
        )
    assert build(db, date(2026, 12, 10)) == before
    assert build(db, date(2027, 1, 15))[DEVONSHIRE] != before[DEVONSHIRE]  # dates can't lag for long

    last = pages(db)
    tile = snf.tiles
    monkeypatch.setattr(snf, "tiles", lambda *args: [t | {"verdict": "Unlike Yelp"} for t in tile(*args)])
    result = build_snf(db, TODAY)
    assert not result.ok and "a tile names another site: Yelp" in result.message
    assert pages(db) == last
