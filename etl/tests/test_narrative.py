import copy
import json
from pathlib import Path

import pytest
from jsonschema import Draft7Validator

from fcc_etl.build.narrative import build_narrative, unsupported_numbers
from fcc_etl.build.nearby import Candidate, nearest

ROOT = Path(__file__).parents[2]
SCHEMA = json.loads((ROOT / "contracts/pages.schema.json").read_text())
PAGES = {p.stem: json.loads(p.read_text()) for p in (ROOT / "fixtures/pages/facilities").glob("*.json")}


def page(name):
    return copy.deepcopy(PAGES[name])


def answer(narrative, question):
    return next(f["a"] for f in narrative.faq if f["q"] == question)


@pytest.mark.parametrize("name", sorted(PAGES))
def test_every_home_gets_text_that_fits_the_contract_and_only_uses_recorded_numbers(name):
    built = build_narrative(page(name))
    assert built == build_narrative(page(name))

    filled = page(name) | {"bottom_line": built.bottom_line, "know": built.know, "faq": built.faq}
    filled["card"] |= {"headline": built.headline, "headline_kind": built.headline_kind}
    filled["tiles"] = [
        PAGES["devonshire-oaks"]["tiles"][0] | {"miss": miss} for miss in built.misses.values()
    ]
    validator = Draft7Validator(
        SCHEMA["definitions"]["FacilityPage"] | {"definitions": SCHEMA["definitions"]}
    )
    assert [e.message for e in validator.iter_errors(filled)] == []

    listed = {s["id"] for s in filled["sources"]}
    for part in [built.bottom_line, *built.know, *built.faq]:
        assert set(part["source_ids"]) <= listed
    texts = {text for text, _ in built.claims}
    assert {built.bottom_line["text"], built.headline, *(f["a"] for f in built.faq)} <= texts
    assert [(t, bad) for t, facts in built.claims if (bad := unsupported_numbers(t, facts))] == []


def test_westwood_fine_yields_a_fix_question_and_says_it_is_appealed():
    built = build_narrative(page("westwood-post-acute"))
    fine = built.know[0]
    assert fine["anchor"] == "r-fines"
    assert fine["lead"] == "The state fined it $60,000 (Class A) in May 2026."
    assert "The home has appealed, so this can change." in fine["text"]
    assert fine["question"] == (
        "The state fined you $60,000 in May 2026. What went wrong, and what have you fixed since?"
    )
    assert (built.headline, built.headline_kind) == ("$60,000 state fine, appealed (May 2026)", "serious")
    assert "The state fined it 11 times, $141,000 in total." in answer(built, "Has it been fined?")
    assert "Medicare fined it 2 times, $31,936 in total." in answer(built, "Has it been fined?")


def test_devonshire_yields_the_dropped_finding_and_state_fine_callouts():
    home = page("devonshire-oaks")
    # A state visit on the same day says nothing about what Medicare still lists.
    next(i for i in home["record"]["inspections"] if i["type"] == "state")["date"] = "2023-08-01"
    built = build_narrative(home)
    assert built.misses["inspections"] == {
        "text": "Harm-level finding, Aug 2023: dropped from Medicare’s current data. We keep the history.",
        "source_id": "cms_archive",
        "as_of": "2024-06-26",
    }
    assert built.misses["state-fines"]["text"] == (
        "State fines: $75,000 (Aug 2023 to Feb 2026). Medicare’s site doesn’t show California state fines."
    )
    assert built.know[0]["lead"] == "In August 2023, inspectors found a resident was harmed."
    assert "The 3 routine inspections since then found no harm." in built.know[0]["text"]
    assert (built.headline, built.headline_kind) == ("Resident harmed (Aug 2023)", "serious")


def test_a_withdrawn_finding_is_never_shown_as_a_dropped_one():
    # Medicare still lists the September 2026 inspection, just not this finding any more.
    home = page("devonshire-oaks")
    home["record"]["inspections"] = [i for i in home["record"]["inspections"] if i["date"] != "2023-08-01"]
    home["record"]["inspections"][0]["findings"][0] |= {"severity": "G", "in_current_source": False}
    built = build_narrative(home)
    assert "inspections" not in built.misses
    assert answer(built, "Has a resident been harmed here?").startswith("Not in the federal inspections")


@pytest.mark.parametrize("other", [{"complaint": False}, {"type": "fire", "complaint": True}])
def test_another_survey_on_the_same_day_never_hides_a_harm_finding(other):
    home = page("devonshire-oaks")
    inspections = home["record"]["inspections"]
    harm = next(i for i in inspections if i["date"] == "2023-08-01")
    harm["complaint"] = True
    listed = next(i for i in inspections if i["type"] == "federal" and i["source_id"] == "cms")
    inspections.append(listed | {"id": "same-day", "date": "2023-08-01"} | other)
    built = build_narrative(home)
    assert (built.headline, built.headline_kind) == ("Resident harmed (Aug 2023)", "serious")
    assert built.misses["inspections"]["text"].startswith("Harm-level finding, Aug 2023")


def test_a_new_license_never_looks_clean_after_an_owner_change():
    built = build_narrative(page("atria-foster-square-new"))
    assert built.know[0]["lead"] == "The license changed on 24 July 2026."
    assert built.know[1]["lead"] == "The state upheld 8 of 37 complaint allegations on the previous license."
    assert built.misses["owner-change"]["text"] == (
        "New license since July 2026. The previous license has 8 upheld allegations, "
        "3 serious (Type A) citations and 11 Type B citations."
    )
    assert (built.headline, built.headline_kind) == ("8 allegations upheld (old license)", "serious")


def test_an_old_license_never_hides_problems_on_the_current_one():
    home = page("atria-foster-square-new")
    home["record"]["citations"] |= {"type_a": 2, "allegations": 1, "upheld": 1}
    home["owner_change"]["other_citations"] |= {"type_a": 0, "type_b": 4, "upheld": 0}
    built = build_narrative(home)
    assert (built.headline, built.headline_kind) == ("2 serious citations", "serious")
    assert [k["lead"] for k in built.know[1:]] == [
        "The state upheld 1 of 1 complaint allegation on its current license.",
        "The state gave it 2 serious (Type A) citations on its current license "
        "and 4 Type B citations on the previous license.",
    ]


def test_nursing_home_text_stays_true_on_mixed_records():
    home = page("us-cms-example")
    home["certs"]["medicaid"] = True
    home["record"]["inspections"] = home["record"]["inspections"][:1]
    good = home["record"]["rehab"]["rows"][0] | {"verdict": "better"}
    bad = good | {"label": "Infections that needed a hospital stay", "verdict": "worse"}
    home["record"]["rehab"]["rows"] = [good, bad]
    charge = {"amount": 412.3712, "year": 2025, "source_id": "cms", "as_of": "2026-11-01"}
    home["cost"] |= {"kind": "listed_charge", "listed_charge": charge}
    built = build_narrative(home)
    # Medicare rates each measure, not rehab as a whole.
    assert built.know[0]["lead"] == (
        "Medicare rates it worse than the national rate on this rehab measure: "
        "infections that needed a hospital stay."
    )
    assert "good rehab results" not in built.bottom_line["text"]

    home["record"]["rehab"] = None
    leads = [k["lead"] for k in build_narrative(home).know]
    # No state average to compare with doesn't mean no figure.
    assert "Nursing time is 5.06 hours per resident per day." in leads
    assert "Its listed charge was $412 a day in 2025." in leads


def test_the_harm_answer_includes_a_state_finding_that_a_resident_died():
    home = page("westwood-post-acute")
    home["record"]["inspections"] = []
    fine = next(f for f in home["record"]["fines"] if f["amount"] == 60000)
    fine["class"] = "AA"
    said = (
        "The state fined it $60,000 (Class AA) in May 2026. "
        "Class AA means the state found the problem caused a resident’s death."
    )
    question = "Has a resident been harmed here?"
    assert answer(build_narrative(home), question) == f"{said} The home has appealed, so this can change."
    fine["status"] = "paid"
    assert answer(build_narrative(home), question) == f"Yes. {said}"


def test_missing_records_are_never_called_clean():
    home = page("us-cms-example")
    home["coverage"] = []
    home["record"] |= {"inspections": [], "fines": [], "staffing": None, "rehab": None}
    built = build_narrative(home)
    assert len(built.know) == 3
    assert (built.headline, built.headline_kind) == ("No inspection record yet", "plain")
    assert not {"Has it been fined?", "Has a resident been harmed here?"} & {f["q"] for f in built.faq}
    assert "no fines" not in built.bottom_line["text"]


def test_the_number_check_catches_a_number_the_record_does_not_have():
    facts = ["amount 60000", "issued 2026-05-20"]
    assert unsupported_numbers("Fined $60,000 on 20 May 2026.", facts) == []
    assert unsupported_numbers("Fined $61,000 in May 2025.", facts) == ["61,000", "2025"]


def test_nearby_is_the_3_closest_of_the_same_kind_in_a_straight_line():
    card = PAGES["devonshire-oaks"]["card"] | {"lat": 37.0, "lng": -122.0}

    def place(slug, lat, **extra):
        return Candidate(card | {"slug": slug, "city": "Belmont", "lat": lat} | extra, ["cms"], "2026-11-01")

    others = [
        place("far", 37.3),
        place("too-far", 39.0),
        place("near", 37.01),
        place("other-kind", 37.001, kind="rcfe"),
        place("no-location", None),
        place("middle", 37.1),
        place("farther", 37.4),
        place(card["slug"], 37.0),
    ]
    found = nearest(card, others)
    # One degree of latitude is 69.1 miles.
    assert [(p["slug"], p["distance_mi"]) for p in found] == [("near", 0.7), ("middle", 6.9), ("far", 20.7)]
    assert found[0]["type_line"] == "Nursing home in Belmont, 38 beds"
