"""The page of a nursing home, from rows that jobs/build_snf.py reads. No database and no AI here.

Outside California a page has Medicare's record only.
"""

import hashlib
import json
import re
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import date, datetime

from fcc_etl.build import rcfe
from fcc_etl.build.city_names import city_name
from fcc_etl.build.narrative import DANGER, HARM, build_narrative
from fcc_etl.score import score_snf

HISTORY_YEARS = 5
"""How far back findings go once Medicare's file has dropped them. The state's fines go back as far."""
MAX_OWNERS = 10
SMALL_HOME = 6
"""Beds. In a home this small, what a report says about a resident can identify them."""

CARE_COMPARE = "https://www.medicare.gov/care-compare/details/nursing-home/"
CAL_HEALTH_FIND = "https://www.cdph.ca.gov/Programs/CHCQ/LCP/CalHealthFind/Pages/"
STATE_AGENCIES = (
    "https://www.cms.gov/medicare/health-safety-standards/quality-safety-oversight-general-information"
    "/contact-information"
)
"""Medicare's list of the state offices that take complaints."""

# What a state money report can plausibly say. Some filings are plainly wrong: $13,763 a day, -1,526%.
PLAUSIBLE = {
    "nursing_cost_per_day": (50, 800),
    "listed_charge_per_day": (100, 2500),
    "operating_margin_pct": (-100, 60),
    "turnover_pct": (0, 200),
    "registry_share": (0, 1),
}


@dataclass(frozen=True)
class Averages:
    """What a home is compared with."""

    by_state: dict[str, dict]
    """Medicare's averages (xcdc-v8bm) by state code, and NATION."""
    periods: dict[str, tuple[str, str]]
    """Measure code: first and last day (qmdc-9999)."""
    national: list[dict]
    """Medicare's national rehab rates (5sqm-2qku). Some releases leave them out."""
    medians: dict[str, dict[str, float]]
    """Of the state money reports: "ca" or a county, then the hcai_reports column."""
    temp_median: float | None
    """California's median contract_share in the payroll data."""


@dataclass(frozen=True)
class Home:
    id: str
    slug: str
    state: str
    status: str
    provider: dict
    """Its cms_providers row, with `data` parsed."""
    lat: float | None
    lng: float | None
    ids: dict[str, str | None]
    sources: dict[str, dict]
    """What we have for it: cms, and in California cdph (its state id is known), hcai and pbj."""
    surveys: set[tuple[str, str]]
    """Date and type of each inspection Medicare lists now, with or without findings (svdt-c123)."""
    findings: list[dict]
    """From cms_findings."""
    penalties: list[dict]
    owners: list[dict]
    rehab: dict[str, dict]
    """fykj-qjee by measure code."""
    claims: dict[str, dict]
    """ijh5-nb2v by measure code."""
    fines: list[dict] = field(default_factory=list)
    """Its cdph_penalties."""
    fines_since: str | None = None
    report: dict | None = None
    """Its latest hcai_reports row."""
    payments: list[dict] = field(default_factory=list)
    payroll: dict | None = None
    """Its latest pbj_quarters row."""
    narratives: dict[str, list[dict]] = field(default_factory=dict)
    """Summaries that passed the checks, by the report's address: plain, quotes and sentences."""

    @property
    def listed(self) -> bool:
        return self.provider["removed_from_source_at"] is None

    def cite(self, source: str) -> dict:
        return {"source_id": source, "as_of": self.sources[source]["as_of"]}


def build_page(home: Home, averages: Averages, indexed: set[str], today: date) -> dict:
    """Everything but nearby[]. Raises ValueError if the home can't have a page."""
    provider, cms = home.provider, home.cite("cms")
    california = home.state == "ca"
    if not all(provider[name] for name in ("address", "city", "zip", "county")):
        raise ValueError("Medicare gives no full address")

    inspections = _inspections(home, f"{today.year - HISTORY_YEARS}-01-01")
    sources = dict(home.sources)
    if archived := [i for i in inspections if i["source_id"] == "cms_archive"]:
        sources["cms_archive"] = _archive(home, max(i["as_of"] for i in archived))
    narratives = _narratives(home)
    if narratives:
        inspections += narratives
    else:
        sources.pop("chf", None)

    name, beds = title(provider["name"]), provider["beds"]
    type_line = f"Nursing home, {_count(beds, 'bed')}" if beds else "Nursing home"
    address = {
        "city": city_name(home.state, title(provider["city"])),
        "zip": provider["zip"][:5],
        "county": title(provider["county"]),
        "lat": home.lat,
        "lng": home.lng,
    }
    programs = provider["provider_type"] or ""
    takes = {p: p.title() in programs if home.listed and programs else None for p in ("medicare", "medicaid")}
    if not home.listed:
        takes = dict.fromkeys(takes, False)
    stars = {key: provider[key] for key in ("overall", "inspection", "staffing", "qm")}
    stars = stars | cms if home.listed and any(stars.values()) else None
    money = _money(home, averages)
    charge = next((r for r in money["rows"] if r["label"] == LISTED_CHARGE), None) if money else None
    score = score_snf()
    page = {
        "v": 1,
        "slug": home.slug,
        "facility_id": home.id,
        "kind": "snf",
        "scope": "ca_full" if california else "us_cms",
        "state": home.state,
        "status": home.status,
        "robots": "index" if home.status != "closed" and (california or home.state in indexed) else "noindex",
        "name": name,
        "type_line": type_line,
        "address": {"street": title(provider["address"])} | address,
        "phone": _phone(provider["phone"]),
        "capacity": beds,
        "small_home": bool(beds and beds <= SMALL_HOME),
        "identity": cms,
        "ids": home.ids,
        "certs": takes | {"alw": None} | cms,
        "care": None,
        "license": None,
        "owner_change": None,
        "closed_on": None,
        "score": {
            "status": score.status,
            "quality": score.quality,
            "reasons": score.reasons,
            "source_ids": ["cms"],
            "as_of": cms["as_of"],
        },
        "stars": stars,
        "record": {
            "inspections": inspections,
            "fines": _fines(home),
            "complaints": _complaints(california),
            "staffing": _staffing(home, averages),
            "rehab": _rehab(home, averages),
            "money": money,
            "owners": _owners(home),
            "rcfe_reports": [],
            "citations": None,
        },
        "cost": {
            "kind": "listed_charge" if charge else "not_public",
            "listed_charge": charge
            and {"amount": charge["value"], "year": money["year"]} | home.cite("hcai"),
            "county_range": None,
            "ask_items": ASK_ITEMS,
        },
        "call_first": [] if home.status == "closed" else CALL_FIRST,
        "cant_tell": CANT_TELL_CA if california else CANT_TELL_US,
        "nearby": [],
        "concern": {
            "regulator": "cdph" if california else "state",
            "complaint_url": f"{CAL_HEALTH_FIND}Complaint.aspx" if california else STATE_AGENCIES,
            "county": address["county"],
        },
        "sources": list(sources.values()),
        "coverage": _coverage(home, inspections),
    }
    page["data_changed_at"] = f"{max(s['as_of'] for s in sources.values())}T00:00:00Z"
    page["facts"] = _facts(home, page, charge)
    page["questions_more"] = _questions(home, page)

    narrative = build_narrative(page)
    page["bottom_line"], page["know"], page["faq"] = narrative.bottom_line, narrative.know, narrative.faq
    page["tiles"] = [t | {"miss": narrative.misses.get(t["id"])} for t in tiles(home, page)]
    if named := rcfe.COMPETITORS.search(json.dumps(page["tiles"], ensure_ascii=False).replace(name, "")):
        raise ValueError(f"a tile names another site: {named[0]}")
    page["card"] = {
        "slug": home.slug,
        "name": name,
        "kind": "snf",
        "scope": page["scope"],
        **address,
        "capacity": beds,
        "quality": None,
        "stars": stars and stars["overall"],
        "headline": narrative.headline,
        "headline_kind": narrative.headline_kind,
        "type_line": type_line,
        "flags": {"memory": None, "hospice": None, "non_ambulatory": None, **takes, "alw": None},
    }
    return page


CALL_FIRST = [
    "Is there a bed?",
    "Is Mom’s insurance plan accepted?",
    "What is the actual daily rate? Ask for it in writing.",
]
ASK_ITEMS = [
    "Daily rate for the room",
    "What the daily rate leaves out",
    "Extra charges, such as supplies, laundry and therapy",
    "Deposit, and whether any of it is refunded",
    "How much the price went up each year for the last 3 years",
]
_BED = {"lead": "Whether a bed is open today.", "text": "Not public. Call."}
_PLANS = {
    "lead": "Which Medicare Advantage plans it takes.",
    "text": "Not public in one place. Ask the plan and the home.",
}
_LATER = {"lead": "Anything after the data dates on this page.", "text": None}
CANT_TELL_CA = [
    _BED,
    {
        "lead": "The price you’d pay.",
        "text": "Not public. A listed charge is not a price, and prices families report are ranges,"
        " not quotes.",
    },
    _PLANS,
    {
        "lead": "The list of complaints and what happened.",
        "text": "Not available here yet. See Cal Health Find.",
    },
    {
        "lead": "Lawsuits, how families rate it, food and daily life.",
        "text": "Not collected anywhere public. Visit, including on a weekend, and talk to the Ombudsman.",
    },
    _LATER,
]
CANT_TELL_US = [
    {
        "lead": "State fines, state reports and finances.",
        "text": "We only have Medicare’s records outside California.",
    },
    _BED,
    {"lead": "The price you’d pay.", "text": "Not public. Ask for it in writing."},
    _PLANS,
    {"lead": "The list of complaints and what happened.", "text": "Not available here."},
    {
        "lead": "Lawsuits, how families rate it, food and daily life.",
        "text": "Not collected anywhere public. Visit, including on a weekend.",
    },
    _LATER,
]


# Inspections and fines -------------------------------------------------------


def _inspections(home: Home, since: str) -> list[dict]:
    """Newest first, without findings that Medicare withdrew or dropped from before `since`."""
    groups: dict[tuple[str, str, bool], list[dict]] = {}
    for day, survey in home.surveys:
        # Standard inspections are listed even if they found nothing.
        if survey.endswith("Standard"):
            groups[day, "fire" if survey.startswith("Fire") else "federal", False] = []
    oldest: dict[str, str] = {}
    """The oldest standard inspection Medicare still lists, Health and Fire Safety."""
    for day, survey in [
        *((day, survey.removesuffix(" Standard")) for day, survey in home.surveys if "Standard" in survey),
        *(
            (row["survey_date"], row["survey_type"])
            for row in home.findings
            if row["standing"] == "current" and row["standard"] == "Y"
        ),
    ]:
        oldest[survey] = min(day, oldest.get(survey, day))
    for row in home.findings:
        standard, infection = row["standard"] == "Y", row["infection_control"] == "Y"
        complaint = not standard and (row["complaint"] == "Y" or not infection)
        survey = "Standard" if standard else "Complaint" if complaint else None
        listed = f"{row['survey_type']} {survey}" if survey else "Infection Control"
        if row["standing"] == "aged_out":
            # If Medicare still lists the inspection, it took the finding back.
            if row["survey_date"] < since or (row["survey_date"], listed) in home.surveys:
                continue
            # Standard inspections leave the file oldest first. A newer one that is gone didn't get too old:
            # Medicare took it back, or lists it under another date.
            if standard and row["survey_date"] > oldest.get(row["survey_type"], "9999"):
                continue
        elif row["standing"] != "current":
            continue
        kind = "federal" if row["survey_type"] == "Health" else "fire"
        groups.setdefault((row["survey_date"], kind, complaint), []).append(row)

    # One survey is either in Medicare's file or not. Anything else left of it was withdrawn.
    groups = {
        key: [row for row in rows if row["standing"] == "current"] or rows for key, rows in groups.items()
    }
    inspections, used = [], set()
    for (day, kind, complaint), rows in sorted(_without_old_dates(groups).items(), reverse=True):
        archived = bool(rows) and rows[0]["standing"] != "current"
        findings = []
        for row in sorted(rows, key=lambda r: (r["scope_severity"], r["tag"]), reverse=True):
            id = f"{day}-{row['tag']}"
            if id in used:
                id = f"{id}-{kind}-{'complaint' if complaint else 'routine'}-{row['scope_severity']}"
            if id in used:  # the same finding under an old and a new Medicare number
                continue
            used.add(id)
            findings.append(
                {
                    "id": id,
                    "check": "pending",
                    "plain": None,
                    "quotes": [],
                    "source_sentences": [],
                    "tag": row["tag"],
                    "tag_text": " ".join((row["description"] or "").split()) or None,
                    "severity": row["scope_severity"],
                    "source_url": f"{CARE_COMPARE}{row['ccn']}",
                    "in_current_source": not archived,
                }
            )
        notes = []
        if rows and all(r["standard"] != "Y" and r["complaint"] != "Y" for r in rows) and not complaint:
            notes.append("This was an infection-control check, not a full inspection.")
        if any("Y" in (row["idr"], row["iidr"]) for row in rows):
            notes.append("The home is disputing at least one of these findings.")
        inspections.append(
            {
                "id": f"{day}-{kind}{'-complaint' if complaint else ''}",
                "date": day,
                "type": kind,
                "complaint": complaint,
                "findings": findings,
                "note": " ".join(notes) or None,
                "source_id": "cms_archive" if archived else "cms",
                "as_of": max(r["last_seen_on"] for r in rows) if archived else home.sources["cms"]["as_of"],
            }
        )
    return inspections


def _without_old_dates(groups: dict) -> dict:
    """Medicare gave most fire inspections a new date by 2026, and a few others. The same findings then left
    its file under the old date, so they would count twice. Any that didn't move along were withdrawn."""

    def moved(day: str, kind: str, complaint: bool, rows: list[dict]) -> bool:
        if not rows or complaint or rows[0]["standing"] == "current":
            return False
        if _is_check(rows):
            return False
        tags = {row["tag"] for row in rows}
        for (other_day, *other_kind), others in groups.items():
            gap = abs(days_between(day, other_day))
            if other_kind != [kind, complaint] or not 0 < gap <= (120 if kind == "fire" else 15):
                continue
            if _is_check(others):
                continue
            other_tags = {row["tag"] for row in others}
            if not others:
                same = gap <= 60  # Medicare now says this inspection found nothing
            else:
                same = _last_seen(others) > _last_seen(rows) and (
                    tags == other_tags or (gap <= 60 and bool(tags & other_tags))
                )
            if same:
                return True
        return False

    return {key: rows for key, rows in groups.items() if not moved(*key, rows)}


def _is_check(rows: list[dict]) -> bool:
    """An infection-control check, for findings that aren't from a complaint. A group without any is a full
    inspection that found nothing."""
    return bool(rows) and all(row["standard"] != "Y" for row in rows)


def _last_seen(rows: list[dict]) -> str:
    return max(row["last_seen_on"] for row in rows)


def _archive(home: Home, released_on: str) -> dict:
    return home.sources["cms"] | {
        "id": "cms_archive",
        "name": f"Medicare (CMS), archived release of {_day(released_on)}",
        "url": "https://data.cms.gov/provider-data/archived-data/nursing-homes",
        "as_of": released_on,
        "agency_date": released_on,
        "expected_days": None,
    }


def _narratives(home: Home) -> list[dict]:
    """What the state's reports say, in plain English, for the fines on the page."""
    if "chf" not in home.sources or (home.provider["beds"] or 0) <= SMALL_HOME:
        return []
    found, used = [], set()
    for row in home.fines:
        url = _report_url(row)
        items = home.narratives.get(url)
        if not items or url in used or not _stands(row):
            continue
        used.add(url)
        key = f"state-{row['penalty_number']}"
        findings = [
            {
                "id": f"{key}-{hashlib.sha256(item['plain'].encode()).hexdigest()[:10]}",
                "check": "passed",
                "plain": item["plain"],
                "quotes": item["quotes"],
                "source_sentences": item["sentences"],
                "tag": None,
                "tag_text": None,
                "severity": None,
                "source_url": url,
                "in_current_source": True,
            }
            for item in items
        ]
        found.append(
            {
                "id": key,
                "date": row["citation_date"] or row["issue_date"],
                "type": "state",
                "complaint": bool(re.search(r"\d", row["intake_ids"] or "")),
                "findings": findings,
                "note": "From the state’s report for the fine it issued.",
                **home.cite("chf"),
            }
        )
    return found


def _fines(home: Home) -> list[dict]:
    fines = [_state_fine(home, row) for row in home.fines if _stands(row)]
    count: dict[str, int] = {}
    for row in sorted(home.penalties, key=lambda r: (r["penalty_date"], r["penalty_key"])):
        day, denial = row["penalty_date"], row["penalty_type"] == "Payment Denial"
        if not denial and not row["fine_amount"]:
            continue
        count[day] = count.get(day, 0) + 1
        reason = None
        if denial and row["denial_days"] and row["denial_start"]:
            days = _count(row["denial_days"], "day")
            start = _day(row["denial_start"])
            reason = f"No Medicare or Medicaid payment for new residents for {days}, from {start}."
        fines.append(
            {
                "id": f"{day}-{count[day]}",
                "source": "federal",
                "kind": "payment_denial" if denial else "fine",
                "class": None,
                "amount": None if denial else row["fine_amount"],
                "issued": day,
                "reason": reason,
                "status": None,
                "narrative_url": None,
                **home.cite("cms"),
            }
        )
    return sorted(fines, key=lambda f: (f["issued"], f["id"]), reverse=True)


def _amount(row: dict) -> int | None:
    return row["amount_initial"] if row["amount_final"] is None else row["amount_final"]


def _stands(row: dict) -> bool:
    """Not a warning without a fine, not dropped, and not taken out of the state's file before its time."""
    if (_amount(row) or 0) <= 0 or re.search(r"drop|no penalty", row["class_final"] or "", re.IGNORECASE):
        return False
    gone = row["removed_from_source_at"]
    # The file goes back 5 years.
    return not gone or days_between(row["issue_date"], gone) > 4.5 * 365


def _report_url(row: dict) -> str | None:
    parts = row["url_pt1"], row["url_pt2"], row["url_pt3"]
    return f"{CAL_HEALTH_FIND}{parts[0]}.aspx?{parts[1]}={parts[2]}" if all(parts) else None


def _state_fine(home: Home, row: dict) -> dict:
    # A fine tripled for a repeat ("A Trebled") is still Class A.
    grade = re.match(r"(AA|A|B)(?: Trebled)?$", row["class_final"] or row["class_initial"] or "")
    if row["disposition"] == "Closed":
        status = "closed" if (row["balance"] or 0) > 0 else "paid"
    else:
        status = "appealed" if row["appeal_received_date"] else "open"
    return {
        "id": row["penalty_number"],
        "source": "state",
        "kind": "fine",
        "class": grade and grade[1],
        "amount": _amount(row),
        "issued": row["issue_date"],
        "reason": _reason(row, grade and grade[1]),
        "status": status,
        "narrative_url": _report_url(row),
        **home.cite("cdph"),
    }


def _reason(row: dict, grade: str | None) -> str:
    final, category = row["class_final"] or "", row["category"] or ""
    if "NHPPD" in row["penalty_type"]:
        days = re.search(r"(\d+) - (\d+) Days", final)
        text = f"Too few nursing hours{f' ({days[1]} to {days[2]} days)' if days else ''}."
        start, end = row["violation_from"], row["violation_to"]
        if start and end:
            first = _day(start) if start[:4] != end[:4] else _day(start).rsplit(" ", 1)[0]
            text += f" Period checked: {first} to {_day(end)}."
        return text
    if "Falsification" in row["penalty_type"]:
        return "False information in its records."
    what = {"Abuse/Facility Not Self Reported": "abuse, not reported by the home"}.get(category)
    what = what or category.lower()
    lead = f"Class {grade} citation" if grade else "State penalty"
    return f"{lead}: {what}." if what else f"{lead}."


def _complaints(california: bool) -> dict:
    if california:
        note = (
            "Not available here yet. California doesn’t yet share its list of nursing-home complaints in a"
            " form we can use. You can look them up on the state’s Cal Health Find website."
        )
        return {"available": False, "url": f"{CAL_HEALTH_FIND}Home.aspx", "note": note, "items": []}
    note = "Not available here. We only have Medicare’s records outside California."
    return {"available": False, "url": None, "note": note, "items": []}


def _coverage(home: Home, inspections: list[dict]) -> list[dict]:
    def first(source: str) -> str | None:
        return min((i["date"] for i in inspections if i["source_id"] == source), default=None)

    as_of = home.sources["cms"]["as_of"]
    cms = first("cms")
    if not home.listed:
        note = "Medicare no longer lists this home."
    elif cms:
        note = f"Medicare’s current file has its inspections since {_day(cms)}."
    else:
        note = "Medicare’s current file has no inspection of it yet."
    found = [{"source": "cms", "since": cms or as_of, "note": note}]
    if old := first("cms_archive"):
        note = f"Findings since {_day(old)} that Medicare’s current file no longer has."
        found.append({"source": "cms_archive", "since": old, "note": note})
    if "cdph" in home.sources:
        since = home.fines_since or home.sources["cdph"]["as_of"]
        found.append({"source": "cdph", "since": since, "note": f"State fines since {_month(since)}."})
    if chf := first("chf"):
        found.append({"source": "chf", "since": chf, "note": "Only the reports we have read."})
    return found


# Staffing, rehab, money, owners ----------------------------------------------


def _measure(label: str, period: str, value: float | None, display: str, unit: str, **rest) -> dict:
    empty = dict.fromkeys(("state", "us", "county", "adjusted", "verdict", "note"))
    row = {"label": label, "period": period, "value": value, "display": display, "unit": unit}
    return row | empty | rest


HOURS = {
    "Registered nurse": "Reported RN Staffing Hours per Resident per Day",
    "Licensed practical or vocational nurse": "Reported LPN Staffing Hours per Resident per Day",
    "Nurse aide": "Reported Nurse Aide Staffing Hours per Resident per Day",
    "Total nursing": "Reported Total Nurse Staffing Hours per Resident per Day",
    "Weekend total": "Total number of nurse staff hours per resident per day on the weekend",
    "Weekend registered nurse": "Registered Nurse hours per resident per day on the weekend",
}
TURNOVER = {
    "Nursing staff turnover": ("turnover", "Total nursing staff turnover"),
    "Registered nurse turnover": ("rn_turnover", "Registered Nurse turnover"),
}
MEDIAN = "The California figure is a median."


def _staffing(home: Home, averages: Averages) -> dict | None:
    rows, conflicts = [], []
    data, cms = home.provider["data"], home.cite("cms")
    state, us = averages.by_state.get(home.state.upper(), {}), averages.by_state.get("NATION", {})
    if home.listed:
        period = _period(averages.periods.get("STAFFING_LEVELS"))
        for label, column in HOURS.items():
            if (value := _number(data.get(column))) is not None:
                compare = {"state": _number(state.get(column), 2), "us": _number(us.get(column), 2)}
                text = f"{value:.2f}"
                unit = "hours per resident per day"
                rows.append(
                    _measure(label, period, round(value, 2), text, unit, **compare, adjusted="raw", **cms)
                )
        period = _period(averages.periods.get("STAFFING_TURNOVER"))
        for label, (column, average) in TURNOVER.items():
            if (value := home.provider[column]) is not None:
                compare = {"state": _number(state.get(average), 1), "us": _number(us.get(average), 1)}
                rows.append(
                    _measure(
                        label, period, round(value, 1), f"{value:.1f}%", "%", **compare, adjusted="raw", **cms
                    )
                )

    # Medicare blanks the hours of a home whose payroll data it couldn't validate. The payroll file has them.
    valid = any(row["label"] == "Total nursing" for row in rows)
    payroll = home.payroll["contract_share"] if home.payroll and valid else None
    turnover, temps = plausible(home.report, "turnover_pct"), plausible(home.report, "registry_share")
    comparable = home.report and home.report["comparable"] == "Comparable"
    medians = averages.medians.get("ca", {}) if comparable else {}
    year = home.report and _report_period(home.report)
    if turnover is not None:
        hcai, median = home.cite("hcai"), _number(medians.get("turnover_pct"), 1)
        display = f"{turnover:.1f}%"
        missing = "Medicare has no turnover figure for this home."
        federal = next((row for row in rows if row["label"] == "Nursing staff turnover"), None)
        if federal:
            values = [
                {"display": federal["display"], "text": f"of nursing staff, {federal['period']}.", **cms},
                {"display": display, "text": f"of employees, {year}.", **hcai},
            ]
            reason = "They count different staff over different months."
            conflicts.append({"topic": "Staff turnover", "values": values, "reason": reason})
        else:
            rows.append(
                _measure(
                    "Staff turnover",
                    year,
                    round(turnover, 1),
                    display,
                    "%",
                    state=median,
                    adjusted="raw",
                    note=f"{MEDIAN} {missing}" if median is not None else missing,
                    **hcai,
                )
            )
    if payroll is not None:
        row = round(payroll * 100, 1), _quarter(home.payroll["quarter_start"]), averages.temp_median, "pbj"
    elif temps is not None:
        row = round(temps * 100, 1), year, medians.get("registry_share"), "hcai"
    else:
        row = None
    if row:
        value, period, median, source = row
        rows.append(
            _measure(
                "Temp staff share of nursing hours",
                period,
                value,
                f"{value}%",
                "%",
                state=None if median is None else round(median * 100, 2),
                adjusted="raw",
                note=None if median is None else MEDIAN,
                **home.cite(source),
            )
        )
        if source == "pbj" and temps is not None:
            values = [
                {"display": f"{value}%", "text": f"of hands-on nursing hours, {period}.", **home.cite("pbj")},
                {
                    "display": f"{temps * 100:.1f}%",
                    "text": f"of hands-on nursing hours, {year}.",
                    **home.cite("hcai"),
                },
            ]
            reason = "The two measure it differently, over different months. Ask the home what it is today."
            conflicts.append({"topic": "Temp (agency) staff", "values": values, "reason": reason})
    if not rows:
        return None
    note = "From payroll records the home reports. It isn’t a head count on a given shift."
    if not valid:
        note = "Medicare shows no nursing hours for this home."
    return {"rows": rows, "conflicts": conflicts, "note": note}


ADJUSTED = (
    "Medicare adjusts the home’s rate for how sick its patients are, then compares it with the national rate."
)
WENT_HOME = "Went home or back to the community"
# Label, the home's rate, Medicare's verdict, how many people, and the national rate. The numbers in the codes
# change when Medicare changes a measure.
REHAB = [
    (WENT_HOME, r"DTC_RS_RATE", r"DTC_COMP_PERF", r"DTC_VOLUME", r"DTC_NAT_OBS_RATE"),
    (
        "Back in hospital within 30 days of leaving, preventable",
        r"PPR_PD_RSRR",
        r"PPR_PD_COMP_PERF",
        None,
        r"PPR_PD_NAT_UNADJUST_AVG",
    ),
    ("Infections that needed a hospital stay", r"HAI_RS_RATE", r"HAI_COMP_PERF", None, r"HAI_NAT_OBS_RATE"),
    (
        "Able to care for themselves and move around at discharge",
        r"S_042_\d+_OBS_RATE",
        None,
        r"S_042_\d+_DENOMINATOR",
        r"S_042_\d+_NATL_OBS_RATE",
    ),
]
VERDICTS = {
    "Better than the National Rate": "better",
    "No Different than the National Rate": "same",
    "Worse than the National Rate": "worse",
}
CLAIMS = {
    "521": (
        "Short stay: sent back to hospital",
        "Percentage of short stay residents who were rehospitalized after a nursing home admission",
    ),
    "522": (
        "Short stay: ER visit",
        "Percentage of short stay residents who had an outpatient emergency department visit",
    ),
    "551": ("Long stay: hospital stays", "Number of hospitalizations per 1000 long-stay resident days"),
    "552": (
        "Long stay: ER visits",
        "Number of outpatient emergency department visits per 1000 long-stay resident days",
    ),
}


def _rehab(home: Home, averages: Averages) -> dict | None:
    if not home.listed:
        return None
    rows, cms = [], home.cite("cms")

    def find(pattern: str | None) -> dict:
        return next((r for code, r in home.rehab.items() if pattern and re.search(f"{pattern}$", code)), {})

    for label, rate, verdict, people, national in REHAB:
        row = find(rate)
        if (value := _number(row.get("Score"), 1)) is None:
            continue
        dates = iso_day(row.get("Start Date")), iso_day(row.get("End Date"))
        period = _period(dates if all(dates) else None)
        if (count := _number(find(people).get("Score"))) is not None:
            period += f", {count:,.0f} {'stays' if verdict else 'residents'}"
        # Only a national rate for the same months. After a release without one, we still have an older one.
        us = next(
            (
                _number(n.get("Score"), 1)
                for n in averages.national
                if re.search(f"{national}$", n.get("Measure Code", ""))
                and (iso_day(n.get("Start Date")), iso_day(n.get("End Date"))) == dates
            ),
            None,
        )
        rows.append(
            _measure(
                label,
                period,
                value,
                f"{value}%",
                "%",
                us=us,
                adjusted="risk_adjusted" if verdict else "raw",
                verdict=VERDICTS.get(find(verdict).get("Score")),
                note=ADJUSTED if verdict else "Medicare gives no verdict.",
                **cms,
            )
        )
    state, us = averages.by_state.get(home.state.upper(), {}), averages.by_state.get("NATION", {})
    visits = False
    for code, (label, average) in CLAIMS.items():
        percent = code.startswith("52")
        places = 1 if percent else 2
        value = _number(home.claims.get(code, {}).get("Adjusted Score"), places)
        if value is None:
            continue
        visits = True
        rows.append(
            _measure(
                label,
                _period(averages.periods.get(code)),
                value,
                f"{value:.1f}%" if percent else f"{value:.2f}",
                "%" if percent else "per 1,000 resident days",
                state=_number(state.get(average), places),
                us=_number(us.get(average), places),
                adjusted="risk_adjusted",
                note="Lower is better.",
                **cms,
            )
        )
    if not rows:
        return None
    note = None
    if visits and any(row["label"] == WENT_HOME for row in rows):
        note = (
            "Hospital and ER visits count what happens during the stay. Going home and preventable"
            " readmissions look at what happens after. Both can be true."
        )
    return {"rows": rows, "note": note}


LISTED_CHARGE = "Listed self-pay charge"
MONEY = [
    ("Spent on nursing care", "nursing_cost_per_day", "$ per patient per day", None),
    ("Profit from care", "operating_margin_pct", "%", None),
    (LISTED_CHARGE, "listed_charge_per_day", "$ per day", "Not the price anyone pays."),
]


def _money(home: Home, averages: Averages) -> dict | None:
    report = home.report
    if not report:
        return None
    hcai, period = home.cite("hcai"), _report_period(report)
    comparable = report["comparable"] == "Comparable"
    state = averages.medians.get("ca", {}) if comparable else {}
    county = averages.medians.get(report["county"], {}) if comparable else {}
    rows = []
    for label, column, unit, note in MONEY:
        if (value := plausible(report, column)) is None:
            continue
        places = 1 if unit == "%" else 0
        compare = {
            "state": _rounded(state.get(column), places),
            "county": _rounded(county.get(column), places),
        }
        if compare["county"] is not None:
            medians = "The California and county figures are medians."
        else:
            medians = MEDIAN if compare["state"] is not None else None
        value = _rounded(value, places)
        rows.append(
            _measure(
                label,
                period,
                value,
                f"{value}%".replace("-", "−") if unit == "%" else f"${value:,}",
                unit,
                **compare,
                note=" ".join(filter(None, (note, medians))) or None,
                **hcai,
            )
        )
    amounts = [payment["amount"] for payment in home.payments]
    # Below 0, or more than it earned: the filing can't be added up.
    if amounts and min(amounts) >= 0 and 0 < sum(amounts) <= (report["care_revenue"] or 0):
        note = "This is legal and common."
        total = sum(amounts)
        label = "Paid to companies tied to its owners"
        rows.append(_measure(label, period, total, f"${total:,}", "$", note=note, **hcai))
    if report["related_facilities"] is not None:
        display = "Yes" if report["related_facilities"] else "No"
        label = "Reports being related to other health facilities"
        rows.append(_measure(label, period, None, display, "yes or no", **hcai))
    mix = _payer_mix(report, hcai)
    return {"year": report["year"], "rows": rows, "payer_mix": mix, "note": None} if rows or mix else None


def _payer_mix(report: dict, cite: dict) -> list[dict]:
    payers = {"Medi-Cal": "medi_cal", "Medicare": "medicare", "Self-pay": "self_pay", "Other": "other"}
    days = {label: report[f"days_{column}"] or 0 for label, column in payers.items()}
    total = report["days_total"] or 0
    if total <= 0 or min(days.values()) < 0 or abs(sum(days.values()) - total) > total / 100:
        return []
    shares = {label: 100 * count / total for label, count in days.items()}
    return [
        {"label": label, "percent": round(share) if share >= 1 else round(share, 1), **cite}
        for label, share in sorted(shares.items(), key=lambda item: -item[1])
        if share >= 0.05
    ]


OWNER_ROLES = {
    "5% OR GREATER DIRECT OWNERSHIP INTEREST": "Direct owner",
    "DIRECT OWNERSHIP INTEREST": "Direct owner",
    "PARTNERSHIP INTEREST": "Partner",
    "GENERAL PARTNERSHIP INTEREST": "General partner",
    "LIMITED PARTNERSHIP INTEREST": "Limited partner",
    "5% OR GREATER INDIRECT OWNERSHIP INTEREST": "Indirect owner",
    "INDIRECT OWNERSHIP INTEREST": "Indirect owner",
}


def _owners(home: Home) -> list[dict]:
    """The business, its chain, then the owners by share. Lenders, officers and managers are left out."""
    data, cms = home.provider["data"], home.cite("cms")
    kind = (data.get("Ownership Type") or "").split(" - ")[0].lower()
    kinds = {"for profit": "for-profit", "non profit": "nonprofit", "government": "government"}
    found = []
    if business := data.get("Legal Business Name"):
        role = f"Licensed business ({kinds[kind]})" if kind in kinds else "Licensed business"
        found.append({"name": title(business), "role": role, "percent": None, "since": None, **cms})
    if chain := data.get("Chain Name"):
        homes = _number(data.get("Number of Facilities in Chain"))
        role = f"Chain it belongs to ({_count(int(homes), 'home')})" if homes else "Chain it belongs to"
        found.append({"name": title(chain), "role": role, "percent": None, "since": None, **cms})

    order = list(dict.fromkeys(OWNER_ROLES.values()))
    people = []
    for row in home.owners:
        role = OWNER_ROLES.get((row.get("Role played by Owner or Manager in Facility") or "").upper())
        name = row.get("Owner Name")
        if not role or not name:
            continue
        if row.get("Owner Type") == "Individual" and name.count(",") == 1:
            name = " ".join(reversed([part.strip() for part in name.split(",")]))
        percent = _number((row.get("Ownership Percentage") or "").removesuffix("%"))
        since = iso_day((row.get("Association Date") or "").removeprefix("since "))
        people.append({"name": title(name), "role": role, "percent": percent, "since": since, **cms})
    people.sort(key=lambda o: (order.index(o["role"]), -(o["percent"] or 0), o["name"]))
    for owner in people:
        if owner["name"] not in {o["name"] for o in found} and len(found) < MAX_OWNERS:
            found.append(owner)
    return found


# The top of the page ---------------------------------------------------------


def _facts(home: Home, page: dict, charge: dict | None) -> list[dict]:
    cms, certs, beds = home.cite("cms"), page["certs"], page["capacity"]
    medicaid = "Medi-Cal" if home.state == "ca" else "Medicaid"
    pays = [name for name, key in (("Medicare", "medicare"), (medicaid, "medicaid")) if certs[key]]
    last = max((i["date"] for i in page["record"]["inspections"] if i["type"] == "federal"), default=None)
    price = {"label": "Price", "value": "Not public", "note": "Ask", **cms}
    if charge:
        value = f"{charge['display']} a day"
        price = {"label": "Listed charge", "value": value, "note": "Not a price", **home.cite("hcai")}
    return [
        {"label": "Size", "value": _count(beds, "bed") if beds else "Not listed", "note": None, **cms},
        {"label": "Pays with", "value": " and ".join(pays) or "Not listed", "note": None, **cms},
        price,
        {"label": "Last inspection", "value": _month(last) if last else "None listed", "note": None, **cms},
    ]


def _questions(home: Home, page: dict) -> list[str]:
    if home.status == "closed":
        return []
    found = []
    if home.provider["data"].get("Provider Changed Ownership in Last 12 Months") == "Y":
        found.append(
            "Medicare says the home changed owners in the last 12 months. What changed for residents?"
        )
    if any(f["status"] in ("open", "appealed") for f in page["record"]["fines"]):
        found.append("You have a state fine that isn’t settled. What is it for, and what have you changed?")
    return [
        *found,
        "How many residents does each aide have on the evening and night shifts?",
        "Who is the nurse in charge at night and on weekends?",
        "Will my parent have the same aides most days?",
        "Can I see your inspection binder?",
    ]


def tiles(home: Home, page: dict) -> list[dict]:
    record = page["record"]
    found = [_warning_tile(home), _inspection_tile(home, record["inspections"])]
    if "cdph" in home.sources:
        found.append(_state_tile(home, [f for f in record["fines"] if f["source"] == "state"]))
    rows = {
        row["label"]: row
        for section in (record["staffing"], record["rehab"])
        if section
        for row in section["rows"]
    }
    found += [
        _rehab_tile(rows.get(WENT_HOME)),
        _nurse_tile(rows.get("Registered nurse"), home.state),
        _turnover_tile(rows.get("Nursing staff turnover") or rows.get("Staff turnover"), home.state),
        _federal_tile([f for f in record["fines"] if f["source"] == "federal"]),
    ]
    return [tile for tile in found if tile]


def _tile(id: str, name: str, number: str, label: str, verdict: str, tone: str, badge: str, cites, **rest):
    cites = [cites] if isinstance(cites, dict) else cites
    return {
        "id": id,
        "title": name,
        "number": number,
        "number_label": label,
        "verdict": verdict,
        "badge": {"tone": tone, "text": badge},
        "details": None,
        "miss": None,
        "chart": None,
        "source_ids": list(dict.fromkeys(c["source_id"] for c in cites)),
        "as_of": max(c["as_of"] for c in cites),
    } | rest


def _warning_tile(home: Home) -> dict | None:
    data = home.provider["data"] if home.listed else {}
    texts, number, label = [], "Flagged", "for abuse, by Medicare"
    if data.get("Special Focus Status") == "SFF":
        number, label = "On the list", "of homes with serious, lasting problems"
        texts.append(
            "Medicare put it in the Special Focus program, so it gets about twice as many inspections."
        )
    elif data.get("Special Focus Status"):
        number, label = "Candidate", "for Medicare’s list of homes with serious, lasting problems"
        texts.append("Its record is bad enough for the Special Focus program, but it isn’t in it.")
    if data.get("Abuse Icon") == "Y":
        texts.append("Medicare’s abuse warning means inspectors cited it for abuse, neglect or exploitation.")
    if not texts:
        return None
    return _tile(
        "medicare-warning",
        "Medicare warning",
        number,
        label,
        " ".join(texts),
        "serious",
        "Serious problem",
        home.cite("cms"),
    )


def _inspection_tile(home: Home, inspections: list[dict]) -> dict | None:
    federal = [i for i in inspections if i["type"] != "state"]
    if not federal:
        return None
    harm = [(i, f) for i in federal for f in i["findings"] if f["severity"] in HARM | DANGER]
    routine = [i for i in federal if i["type"] == "federal" and not i["complaint"]]
    # An infection-control check isn't a full inspection, and dropped ones may lack withdrawn findings.
    full = [i for i in routine if "infection-control" not in (i["note"] or "")]
    since = _month(min(i["date"] for i in federal))
    total = _count(sum(len(i["findings"]) for i in federal), "finding")
    verdict = f"{total} since {since}, including fire safety."
    if harm:
        newest, finding = max(harm, key=lambda pair: (pair[0]["date"], pair[1]["severity"]))
        number, tone, badge = str(len(harm)), "serious", "Serious problem"
        label = f"{'finding' if len(harm) == 1 else 'findings'} of harm or immediate danger"
        verdict = f"The newest is from {_month(newest['date'])} (level {finding['severity']}). {verdict}"
    elif full:
        number, tone, badge = str(len(full[0]["findings"])), "good", "No harm found"
        label = f"{'finding' if number == '1' else 'findings'} at the last routine inspection"
        verdict = f"None with harm. {verdict}"
    else:
        number, tone, badge = (
            str(sum(len(i["findings"]) for i in federal)),
            "plain",
            "No routine inspection yet",
        )
        label = f"{'finding' if number == '1' else 'findings'} since {since}"
        verdict = "None with harm, but we have no routine inspection for it yet."
    details = None
    if (
        home.listed
        and home.provider["data"].get("Most Recent Health Inspection More Than 2 Years Ago") == "Y"
    ):
        details = "Its last full inspection was more than 2 years ago."
    chart = None
    if len(full) > 1:
        rows = [
            {"label": _mon(i["date"]), "value": len(i["findings"]), "display": str(len(i["findings"]))}
            for i in reversed(full[:4])
        ]
        chart = {"caption": "Findings per routine federal inspection", "unit": "findings", "rows": rows}
    args = ("inspections", "Inspections", number, label, verdict, tone, badge, federal)
    return _tile(*args, details=details, chart=chart)


def _state_tile(home: Home, fines: list[dict]) -> dict:
    cite, since = home.cite("cdph"), home.fines_since or home.sources["cdph"]["as_of"]
    head = "state-fines", "State fines"
    if not fines:
        verdict = f"We found none in the state’s records since {_month(since)}."
        return _tile(*head, "None", "state fines found", verdict, "good", "No fines found", cite)
    total = sum(f["amount"] for f in fines)
    grave = [f for f in fines if f["class"] in ("A", "AA")]
    verdict = f"The latest was in {_month(fines[0]['issued'])}."
    if grave:
        verdict += f" Class A or AA, the most serious kinds: {len(grave)}."
    if appealed := sum(f["status"] == "appealed" for f in fines):
        verdict += f" Under appeal: {appealed}."
    largest = sorted(fines, key=lambda f: (-f["amount"], f["issued"]))[:4]
    words = {"appealed": ", appealed", "open": ", open"}
    rows = [
        {
            "label": _short_day(f["issued"]) + words.get(f["status"], ""),
            "value": f["amount"],
            "display": f"${f['amount']:,}",
        }
        for f in largest
    ]
    return _tile(
        *head,
        f"${total:,}",
        f"in {_count(len(fines), 'fine')}",
        verdict,
        "serious" if grave else "caution",
        "Serious problem" if grave else "Fined",
        cite,
        chart={"caption": "Largest fines" if len(fines) > 4 else "Fines issued", "unit": "$", "rows": rows},
    )


def _federal_tile(fines: list[dict]) -> dict | None:
    if not fines:
        return None
    money = [f for f in fines if f["kind"] == "fine"]
    denials = [f for f in fines if f["kind"] == "payment_denial"]
    number, label = "Payment denied", "by Medicare"
    if money:
        number, label = f"${sum(f['amount'] for f in money):,}", f"in {_count(len(money), 'fine')}"
    verdict = f"The latest followed an inspection in {_month(fines[0]['issued'])}."
    if denials:
        verdict += f" Times Medicare stopped paying for new residents: {len(denials)}."
    tone = "serious" if denials else "caution"
    badge = "Serious problem" if denials else "Fined"
    return _tile("federal-fines", "Federal fines", number, label, verdict, tone, badge, fines)


def _chart(row: dict, caption: str, others: list[tuple[str, float | None]]) -> dict:
    places = 2 if "." in row["display"] and not row["display"].endswith("%") else 1
    sign = "%" if row["unit"] == "%" else ""
    rows = [{"label": "This home", "value": row["value"], "display": row["display"]}]
    rows += [
        {"label": label, "value": value, "display": f"{value:.{places}f}{sign}"}
        for label, value in others
        if value is not None
    ]
    return {"caption": f"{caption}, {row['period']}", "unit": row["unit"], "rows": rows}


def _rehab_tile(row: dict | None) -> dict | None:
    if not row:
        return None
    tone, badge, rated = {
        "better": ("good", "Better than national", "better than the national rate"),
        "worse": ("caution", "Worse than national", "worse than the national rate"),
        "same": ("plain", "Same as national", "about the same as the national rate"),
        None: ("plain", "Not rated", None),
    }[row["verdict"]]
    verdict = f"Medicare rates this {rated}." if rated else "Medicare doesn’t rate it."
    if row["us"] is not None:
        verdict = f"Compared with {row['us']}% nationally. {verdict}"
    chart = _chart(row, "Medicare rehab patients who went home", [("National", row["us"])])
    args = ("rehab", "Rehab results", row["display"], "went home after rehab", verdict, tone, badge, row)
    return _tile(*args, chart=chart)


def _nurse_tile(row: dict | None, state: str) -> dict | None:
    if not row or not row["state"]:
        return None
    place, ratio = _place(state), row["value"] / row["state"]
    tone, badge, side = "plain", "About average", "Close to"
    if ratio >= 1.1:
        tone, badge, side = "good", "Above average", "Above"
    elif ratio <= 0.9:
        tone, badge, side = "caution", "Below average", "Below"
    verdict = f"{side} the {place} average of {row['state']:.2f}."
    chart = _chart(row, "Registered-nurse hours", [(place, row["state"]), ("US", row["us"])])
    label = "RN hours per resident per day"
    return _tile("nurse-time", "Nurse time", row["display"], label, verdict, tone, badge, row, chart=chart)


def _turnover_tile(row: dict | None, state: str) -> dict | None:
    if not row or row["state"] is None:
        return None
    place, gap = _place(state), row["value"] - row["state"]
    what = "median" if row["source_id"] == "hcai" else "average"
    tone, badge, side = "plain", f"About {'typical' if what == 'median' else 'average'}", "Close to"
    if gap >= 10:
        tone, badge, side = "caution", "High turnover", "Higher than"
    elif gap <= -10:
        tone, badge, side = "good", "Low turnover", "Lower than"
    verdict = f"{side} the {place} {what} of {row['state']}%."
    others = [(f"{place} median" if what == "median" else place, row["state"]), ("US", row["us"])]
    label = "of staff left in a year"
    chart = _chart(row, row["label"], others)
    return _tile("turnover", "Staff turnover", row["display"], label, verdict, tone, badge, row, chart=chart)


# Text and numbers ------------------------------------------------------------


def _place(state: str) -> str:
    return "California" if state == "ca" else state.upper()


def _count(count: int, noun: str) -> str:
    return f"{count:,} {noun}{'' if count == 1 else 's'}"


def _number(value: object, places: int | None = None) -> float | None:
    """None for 'Not Available' and the like."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if places is None else round(number, places)


def _rounded(value: float | None, places: int) -> float | None:
    return None if value is None else round(value, places) if places else round(value)


def plausible(report: dict | None, column: str) -> float | None:
    value = report and report[column]
    low, high = PLAUSIBLE[column]
    return value if value is not None and low <= value <= high else None


def _phone(phone: str | None) -> str | None:
    digits = re.sub(r"\D", "", phone or "")
    return f"({digits[:3]}) {digits[3:6]}-{digits[6:]}" if len(digits) == 10 else None


def iso_day(day: str | None) -> str | None:
    """'10/01/2023' -> '2023-10-01'."""
    found = re.fullmatch(r"(\d\d)/(\d\d)/(\d{4})", day or "")
    return f"{found[3]}-{found[1]}-{found[2]}" if found else None


def days_between(start: str, end: str) -> int:
    return (date.fromisoformat(end[:10]) - date.fromisoformat(start)).days


def _period(dates: Iterable[str] | None) -> str:
    """'2025', 'Apr to Jun 2026' or 'Oct 2023 to Sep 2025'."""
    if not dates:
        return "latest from Medicare"
    start, end = dates
    if start[:4] != end[:4]:
        return f"{_mon(start)} to {_mon(end)}"
    if (start[5:7], end[5:7]) == ("01", "12"):
        return start[:4]
    return f"{_mon(start)[:3]} to {_mon(end)}" if start[:7] != end[:7] else _mon(end)


def _report_period(report: dict) -> str:
    return _period((report["period_start"], report["period_end"]))


def _quarter(start: str) -> str:
    return _period((start, f"{start[:5]}{int(start[5:7]) + 2:02}-01"))


def _day(iso: str) -> str:
    return f"{int(iso[8:10])} {_month(iso)}"


def _short_day(iso: str) -> str:
    return f"{int(iso[8:10])} {_mon(iso)}"


def _month(iso: str) -> str:
    return f"{datetime.fromisoformat(iso):%B %Y}"


def _mon(iso: str) -> str:
    return f"{datetime.fromisoformat(iso):%b %Y}"


def title(text: str) -> str:
    """'WATERS OF RENO ,THE' -> 'The Waters of Reno'."""
    return rcfe.title(re.sub(r"\s*,\s*", ", ", text))
