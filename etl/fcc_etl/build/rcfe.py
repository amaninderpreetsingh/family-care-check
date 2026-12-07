"""The page of an assisted living (RCFE) license, from the state's file, detail page and reports. No database.

Rules that keep it fair:
- A new owner's page also counts the previous license's record, so it never looks clean.
- What we can't read for sure is unknown (None), never "no". The state's own words are shown instead.
- Allegations come from verify.complaint_items(), never from AI.
"""

import hashlib
import json
import re
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import date

from fcc_etl import verify
from fcc_etl.build.city_names import city_name
from fcc_etl.build.narrative import build_narrative
from fcc_etl.score import RcfeInputs, score_rcfe

SMALL_HOME = 6
INDEX_YEARS = 2
"""How long search engines may list a closed license."""
SEARCH_URL = "https://www.ccld.dss.ca.gov/carefacilitysearch/"
COMPLAINT_URL = "https://www.cdss.ca.gov/inforesources/community-care-licensing"
BOTH = ["cdss", "cdss_reports"]

# The twin of COMPETITORS in src/components/facility/MissCallout.astro, which hides a text that names one.
COMPETITORS = re.compile(
    r"\b(a ?place ?for ?mom|caring\.com|care\.com|seniorly|senior ?advisor|seniorliving\.org|seniorhomes"
    r"|seniors\.fyi|agingcare|ourparents|assistedliving\.org|assisted ?living ?magazine|ready ?rule"
    r"|everyplace|mirador ?living|olera|propublica|nursing ?home ?inspect|nursing ?home ?database"
    r"|nursinghomedata|nursing ?home ?stars|the ?care ?ratings|tea ?and ?slippers|care ?listings|carescout"
    r"|u\.?s\.? ?news|yelp|google)\b",
    re.IGNORECASE,
)


# Reports ----------------------------------------------------------------------------


@dataclass(frozen=True)
class AiItem:
    """A summary item that passed every check."""

    plain: str
    quotes: list[dict]
    """[{"text", "sentence_id"}]"""


@dataclass(frozen=True)
class Report:
    key: str
    license: str
    date: str
    type: str
    items: list[dict]
    fined: bool
    fine_amount: int | None
    """None if there was no fine, or if the report doesn't give one clear total."""
    appealed: bool
    continued: bool
    """A later visit that finished a yearly inspection."""
    listed: bool
    """False: the state took it off the license's list, so it no longer counts."""

    def cited(self, kind: str) -> int:
        return sum(item["citation"] == kind for item in self.items)


def read_report(
    key: str, license: str, day: str, sentences: list[dict], ai: Iterable[AiItem], listed: bool
) -> Report:
    texts = [sentence["text"] for sentence in sentences]
    allegations = verify.complaint_items(sentences)
    complaint = "ALLEGATION(S):" in texts
    visit = next((text for text in texts if text.startswith("TYPE OF VISIT:")), "").lower()
    items = [
        {
            "id": f"{key}-{item['quotes'][0]['sentence_id']}",
            "check": "passed",
            "plain": item["plain"],
            "quotes": item["quotes"],
            "source_sentences": [{"id": q["sentence_id"], "text": q["text"]} for q in item["quotes"]],
            "outcome": OUTCOMES[item["outcome"]],
            "citation": None,
        }
        for item in allegations
    ]

    by_citation: dict[int | None, list[dict]] = {}
    citations = _citations(sentences)
    for item in ai:
        cited = {quote["sentence_id"] for quote in item.quotes}
        place = next((n for n, citation in enumerate(citations) if cited <= citation.ids), None)
        by_citation.setdefault(place, []).append(_ai_item(key, item, sentences))
    for n, citation in enumerate(citations):
        # One item for each citation carries its type, so they add up to the state's count.
        own = by_citation.get(n) or [_raw_item(f"{key}-{citation.id}", citation.text)]
        items += [own[0] | {"citation": citation.kind}, *own[1:]]
    items += by_citation.get(None, [])

    fines = [sentence for sentence in sentences if _assesses(sentence["text"])]
    appeal = [sentence for sentence in sentences if APPEAL.search(sentence["text"])][:1]
    if fines or appeal:
        items.append(_raw_item(f"{key}-fine", [*fines, *appeal]))
    if not items and (
        clean := [sentence for sentence in sentences if NOTHING_CITED.search(sentence["text"])]
    ):
        items.append(_raw_item(f"{key}-clean", clean[:1]))
    return Report(
        key=key,
        license=license,
        date=day,
        type="complaint"
        if complaint
        else "annual"
        if "required" in visit or "annual" in visit
        else "incident"
        if "incident" in visit
        else "other",
        items=items,
        fined=bool(fines),
        fine_amount=_amount([sentence["text"] for sentence in fines]),
        appealed=bool(appeal),
        continued="continuation" in visit,
        listed=listed,
    )


OUTCOMES = {verify.UPHELD: "upheld", verify.NOT_PROVEN: "not_proven", verify.UNFOUNDED: "false", None: None}
APPEAL = re.compile(r"^Citations on this Visit Report are Under Appeal", re.IGNORECASE)
NOTHING_CITED = re.compile(
    r"\bno (?:deficienc(?:y|ies)|citations?)(?: (?:is|are|was|were))?(?: being)?"
    r" (?:cited|issued|observed|noted)",
    re.IGNORECASE,
)


@dataclass
class _Citation:
    id: str
    kind: str
    ids: set[str] = field(default_factory=set)
    text: list[dict] = field(default_factory=list)
    """What was wrong, without the plan to fix it."""


def _citations(sentences: list[dict]) -> list[_Citation]:
    found: list[_Citation] = []
    inside = problem = False
    for sentence in sentences:
        text = sentence["text"]
        if verify.CITATION.fullmatch(text):
            found.append(_Citation(sentence["id"], f"type_{text[-1].lower()}"))
            inside, problem = True, False
        elif text.startswith("SUPERVISORS NAME"):  # the end of the page
            inside = False
        if not inside:
            continue
        found[-1].ids.add(sentence["id"])
        if text.startswith("PLAN OF CORRECTIONS"):
            problem = False
        elif problem and not text.startswith("Failure to correct the cited deficiency"):
            found[-1].text.append(sentence)
        elif text == "DEFICIENCIES":
            problem = True
    return found


def _ai_item(key: str, item: AiItem, sentences: list[dict]) -> dict:
    cited = {quote["sentence_id"] for quote in item.quotes}
    return {
        # From the text: if the owner hides an item, a different one must not be hidden with it.
        "id": f"{key}-{hashlib.sha256(item.plain.encode()).hexdigest()[:10]}",
        "check": "passed",
        "plain": item.plain,
        "quotes": item.quotes,
        "source_sentences": [sentence for sentence in sentences if sentence["id"] in cited],
        "outcome": None,
        "citation": None,
    }


def _raw_item(id: str, sentences: list[dict]) -> dict:
    return {
        "id": id,
        "check": "pending",
        "plain": None,
        "quotes": [],
        "source_sentences": sentences,
        "outcome": None,
        "citation": None,
    }


# "A civil penalty of $500 is being assessed today." Some inspectors write "accessed".
_GIVEN = r"(?:assessed|accessed|issued)"
_NOW = re.compile(rf"\bbeing {_GIVEN}\b|\b(?:assessing|issuing)\b|\b{_GIVEN}(?: on)? today\b", re.IGNORECASE)
_THEN = re.compile(rf"\b{_GIVEN}\b", re.IGNORECASE)
_PENALTY = re.compile(r"\bpenalt(?:y|ies)\b|\$\s?[\d,]+ is being assessed", re.IGNORECASE)
_MAY = r"(?:can|may|might|could|would|will|shall)"
_NO_FINE = re.compile(
    rf"^\W*if\b|\b{_MAY} (?:also )?(?:be {_GIVEN}\b(?!(?: on)? today)|result in\b)|\blead to\b"
    rf"|\bnot (?:be |being )?{_GIVEN}\b"
    r"|\bno (?:\w+ )?civil penalt"
    # Cancelled. Not "hospice waiver", and a fine that "may be reduced on appeal" still stands.
    r"|\b(?<!may be )(?:(?:dismiss|rescind|rescission|cancel|withdr[ae]w|revers|void|refund|reduc)\w*"
    r"|waiv(?:e|es|ed|ing)|set(?:ting)? aside)\b"
    r"|\b(?:is|was|were|been) paid\b",
    re.IGNORECASE,
)
# An earlier or cancelled fine, or how fines work. Only matters if nothing says this one is being given now.
_UNSURE = re.compile(
    r"\b(?:previous(?:ly)?|prior|last|earlier|follow[ -]?up|paid"
    r"|if|when|whenever|unless|until|each time|explained|advised|informed|discussed)\b"
    # "A waiver of the $500 civil penalty", not "hospice waiver of 5". "The penalty is now $0."
    r"|\bwaivers? (?:of|for) (?:(?:the|an?|this|that|th[eo]se|all|your|its|immediate|civil) )*(?:\$|penalt)"
    r"|\bnow \$\s?0(?:\.00)?(?!\d|[.,]\d)",
    re.IGNORECASE,
)
_DOLLARS = re.compile(r"\$\s?(\d[\d,]*)(?:\.\d\d)?(\s*(?:per|a|each|/)\s*(?:day|resident|person|violation))?")


def _assesses(text: str) -> bool:
    return bool(
        _DOLLARS.search(text)
        and _PENALTY.search(text)
        and not _NO_FINE.search(text)
        and (_NOW.search(text) or (_THEN.search(text) and not _UNSURE.search(text)))
    )


def _amount(texts: list[str]) -> int | None:
    """Families read this as what the home was fined, so never a guess or a sum of our own."""
    if any(
        re.search(r"\$\s?[\d,.]+ ?x ?\d|per violation|in addition", text, re.IGNORECASE) for text in texts
    ):
        return None  # "$250 X 2"
    found = {
        (int(amount.replace(",", "")), bool(re.search(r"\btotal\b", text, re.IGNORECASE)))
        for text in texts
        for amount, rate in _DOLLARS.findall(text)
        if not rate
    }
    totals = {amount for amount, total in found if total} or {amount for amount, _ in found}
    return totals.pop() if len(totals) == 1 else None


# Licenses ---------------------------------------------------------------------------


@dataclass(frozen=True)
class License:
    """One license as we hold it. `data` is its row in the state's file, `detail` its FacilityDetail."""

    license: str
    facility_id: str
    slug: str
    status: str
    opened_on: str | None
    closed_on: str | None
    capacity: int | None
    county: str
    lat: float | None
    lng: float | None
    google_place_id: str | None
    alw: bool | None
    """True: on the state's Assisted Living Waiver list. Never False, as the list has no license numbers."""
    data_changed_at: str
    data: dict
    detail: dict | None
    removed: bool
    """The state's file no longer lists it: normal about 5 years after it closed."""
    reports_read: bool
    """False: it left the state's file before we could read them."""
    published_reports: int | None
    """None: we never read them."""
    reports: list[Report]
    sources: dict[str, dict]
    """By id: cdss, cdss_reports and, if alw, dhcs."""

    @property
    def as_of(self) -> str:
        return self.sources["cdss"]["as_of"]

    @property
    def visits(self) -> list[str]:
        """Dates, oldest first."""
        return sorted(_iso(day) for day in self.data["All Visit Dates"].split(",") if day.strip())

    def count(self, *names: str) -> int:
        return sum(int(self.data[name]) for name in names)

    def counts(self) -> dict:
        """The page contract's LicenseCounts."""
        return {
            "license": self.license,
            "type_a": self.count("Inspect TypeA", "Other TypeA", "Complaint Type A"),
            "type_b": self.count("Inspect TypeB", "Other TypeB", "Complaint Type B"),
            "published_reports": self.published_reports,
            "complaint_visits": self.count("Complaint Visits"),
            "allegations": self.count("Total Allegations"),
            "upheld": self.count("Substantiated Allegations"),
            "not_proven": self.count("Unsubstantiated Allegations", "Inconclusive Allegations"),
            "false": self.count("Unfounded Allegations"),
            "source_id": "cdss",
            "as_of": self.as_of,
        }

    def fines(self) -> list[Report]:
        return new_fines(self.reports)


def new_fines(reports: list[Report]) -> list[Report]:
    """The reports that gave a fine, oldest first, without follow-up visits that only mention the last one."""
    found: list[Report] = []
    for report in sorted((r for r in reports if r.fined), key=lambda r: (r.date, r.key)):
        if not (found and _repeats(report, found[-1])):
            found.append(report)
    return [report for report in found if report.listed]


def _repeats(report: Report, last: Report) -> bool:
    """It cites nothing, and says that the same amount "was assessed". Many fines are $500, so the same
    amount alone means nothing."""
    texts = [s["text"] for item in report.items if item["citation"] is None for s in item["source_sentences"]]
    days = (date.fromisoformat(report.date) - date.fromisoformat(last.date)).days
    return (
        0 < days <= 60
        and report.fine_amount is not None
        and report.fine_amount == last.fine_amount
        and not (report.cited("type_a") or report.cited("type_b"))
        and not any(_assesses(text) and _NOW.search(text) for text in texts)
    )


def build_page(home: License, other: License | None, changed_on: str | None, today: date) -> dict:
    """A FacilityPage without nearby[]. `other`: the license before this one, or after a closed one."""
    data, closed = home.data, home.status == "closed"
    previous = other if other and not closed else None
    both = [home, previous] if previous else [home]
    cdss = {"source_id": "cdss", "as_of": home.as_of}
    name = title(data["Facility Name"]) + (" (previous license)" if other and closed else "")
    size = _size(home.capacity)
    care = _care(home) if home.detail else None
    fines = [report for license in both for report in license.fines()]
    address = {
        "city": city_name("ca", title(data["Facility City"])),
        "zip": data["Facility Zip"],
        "county": home.county,
        "lat": home.lat,
        "lng": home.lng,
    }
    page = {
        "v": 1,
        "slug": home.slug,
        "facility_id": home.facility_id,
        "kind": "rcfe",
        "scope": "ca_full",
        "state": "ca",
        "status": home.status,
        "robots": "index" if not closed or _recently_closed(home.closed_on, today) else "noindex",
        "data_changed_at": max(license.data_changed_at for license in both),
        "name": name,
        "type_line": f"Assisted living, {size}" if size else "Assisted living",
        "address": {"street": title(data["Facility Address"])} | address,
        "phone": data["Facility Telephone Number"] or None,
        "capacity": home.capacity,
        # Unknown counts as small: that only hides reviews until there are 3.
        "small_home": home.capacity is None or home.capacity <= SMALL_HOME,
        "identity": cdss,
        "ids": {
            "ccn": None,
            "facid": None,
            "hcai": None,
            "cdss_license": home.license,
            "google_place_id": home.google_place_id,
        },
        "certs": {"medicare": False, "medicaid": False, "alw": home.alw}
        | ({"source_id": "dhcs", "as_of": home.sources["dhcs"]["as_of"]} if home.alw else cdss),
        "care": care and care | cdss,
        "license": _license(home) | cdss,
        "owner_change": other
        and {
            "role": "previous" if closed else "new",
            "other_slug": other.slug,
            "other_license": other.license,
            "date": changed_on,
            "note": "The state lists both licenses at the same address.",
            "other_citations": other.counts(),
        }
        | cdss,
        "closed_on": home.closed_on if closed else None,
        "score": _score(both, fines),
        "stars": None,
        "facts": [fact | cdss for fact in _facts(home, size, care)],
        "questions_more": [] if closed else QUESTIONS,
        "call_first": [] if closed else CALL_FIRST,
        "record": {
            "inspections": [],
            "fines": [],
            "complaints": {
                "available": True,
                "url": report_url(home),
                "note": "Complaints are in the state’s reports on this page.",
                "items": [],
            },
            "staffing": None,
            "rehab": None,
            "money": None,
            "owners": [],
            "rcfe_reports": _reports(both, fines),
            "citations": home.counts(),
        },
        "cost": {"kind": "not_public", "listed_charge": None, "county_range": None, "ask_items": ASK_ITEMS},
        "cant_tell": CANT_TELL if home.alw else [*CANT_TELL[:-1], ALW_UNKNOWN, CANT_TELL[-1]],
        "nearby": [],
        "concern": {"regulator": "ccld", "complaint_url": COMPLAINT_URL, "county": home.county},
        "sources": list(home.sources.values()),
        "coverage": _coverage(both, changed_on),
    }
    story = build_narrative(page)
    page |= {
        "bottom_line": story.bottom_line,
        "know": story.know,
        "faq": story.faq,
        "tiles": _tiles(both, fines, changed_on, story.misses),
        "card": {key: page[key] for key in ("slug", "name", "kind", "scope", "capacity", "type_line")}
        | address
        | {
            "quality": page["score"]["quality"],
            "stars": None,
            "headline": story.headline,
            "headline_kind": story.headline_kind,
            "flags": {
                "memory": care and care["dementia"],
                "hospice": care and (None if care["hospice"] is None else bool(care["hospice"])),
                "non_ambulatory": care
                and (None if care["nonambulatory"] is None else bool(care["nonambulatory"])),
                "medicare": False,
                "medicaid": False,
                "alw": home.alw,
            },
        },
    }
    if named := COMPETITORS.search(json.dumps(page["tiles"], ensure_ascii=False)):
        raise ValueError(f"a tile names another site: {named[0]}")
    return page


CALL_FIRST = ["Is there a room?", "What is the actual monthly price? Ask for it in writing."]
QUESTIONS = [
    "Who is here overnight, and are they awake?",
    "How do you cover care and medicines when staff call in sick?",
    "When would you ask my parent to leave? Show me your 30-day notice.",
    "Can I see a full price list, with levels of care and what triggers an increase?",
]
ASK_ITEMS = [
    "Base monthly rent for the room",
    "Care-level fee, and what moves someone to a higher level",
    "Memory-care add-on",
    "Move-in or community fee, and whether any of it is refunded",
    "How much the price went up each year for the last 3 years",
]
CANT_TELL = [
    {"lead": "Price.", "text": "Not public in California. Ask for the 5 items under Price."},
    {
        "lead": "Staffing levels and turnover.",
        "text": "Assisted living doesn’t report them to the state. Ask, and visit at night or on a weekend.",
    },
    {
        "lead": "Finances, and the owners behind the licensee company.",
        "text": "Not public for assisted living. We show the licensee name only.",
    },
    {"lead": "Falls, hospital trips and other outcomes.", "text": "Not collected for assisted living."},
    {"lead": "Whether there’s a room open.", "text": "Not public. Call."},
    {
        "lead": "Daily life.",
        "text": "Food, how staff treat residents, complaints never filed, and anything newer than the state’s"
        " data.",
    },
]
ALW_UNKNOWN = {
    "lead": "Whether it takes the Medi-Cal Assisted Living Waiver.",
    "text": "We haven’t matched it to the state’s list. Ask the home.",
}


def report_url(home: License) -> str:
    """Never a report's own address: the state numbers reports by their place in the list, which changes."""
    return SEARCH_URL if home.removed else f"{SEARCH_URL}FacDetail/{home.license}"


def _recently_closed(closed_on: str | None, today: date) -> bool:
    if not closed_on:
        return False
    closed = date.fromisoformat(closed_on)
    # 29 February counts as 1 March.
    return (today.year - INDEX_YEARS, today.month, today.day) <= (closed.year, closed.month, closed.day)


def _size(capacity: int | None) -> str | None:
    if not capacity:
        return None
    noun = "bed" if capacity <= SMALL_HOME else "resident"
    return f"{capacity} {noun}{'' if capacity == 1 else 's'}"


def _license(home: License) -> dict:
    licensee, _, second = home.data["Licensee"].partition(";")
    # "707 THAYER LESSEE LLC;ATRIA MANAGEMENT COMPANY LLC". Any other second name is another licensee.
    manages = re.search(r"\b(?:MANAGE\w*|MGMT|MGT)\b", second, re.IGNORECASE)
    ownership = home.detail and "change of ownership" in home.detail["FacilityDetail"]["STATUS"].lower()
    return {
        "licensee": title(licensee if manages else home.data["Licensee"].replace(";", "; ")) or "Not listed",
        "manager": title(second) if manages else None,
        "licensed_on": home.opened_on,
        "note": "The state closed this license after a change of ownership."
        if ownership and home.status == "closed"
        else None,
    }


def _facts(home: License, size: str | None, care: dict | None) -> list[dict]:
    offers = []
    if care and care["dementia"]:
        offers.append("memory care")
    if care and (hospice := care["hospice"]):
        offers.append("hospice" if hospice is True else f"hospice for up to {hospice}")
    offered = ", ".join(offers)
    if home.status == "closed":
        third = ("License closed", _day(home.closed_on) if home.closed_on else "Date not listed", None)
    else:
        third = ("Price", "Not public", "Ask")
    return [
        {"label": label, "value": value, "note": note}
        for label, value, note in (
            ("Size", size or "Not listed", None),
            ("Care", offered[:1].upper() + offered[1:] or "Ask the home", None),
            third,
            ("Last state visit", _month(home.visits[-1]) if home.visits else "None listed", None),
        )
    ]


def _score(both: list[License], fines: list[Report]) -> dict:
    counts = [license.counts() for license in both]
    result = score_rcfe(
        RcfeInputs(
            visits=sum(license.count("Total Visits") for license in both),
            type_a=sum(c["type_a"] for c in counts),
            type_b=sum(c["type_b"] for c in counts),
            upheld=sum(c["upheld"] for c in counts),
            fines=len(fines) if all(license.reports_read for license in both) else None,
        )
    )
    reasons = [reason.replace("'", "’") for reason in result.reasons]
    if len(both) > 1:
        reasons.insert(0, "This counts the previous license’s record too.")
    return {
        "status": result.status,
        "quality": result.quality,
        "reasons": reasons,
        "source_ids": BOTH,
        "as_of": both[0].as_of,
    }


def _reports(both: list[License], fines: list[Report]) -> list[dict]:
    keys = {report.key for report in fines}
    return [
        {
            "id": report.key,
            "license": report.license,
            "date": report.date,
            "type": report.type,
            "items": report.items,
            "fine_amount": report.fine_amount if report.key in keys else None,
            "source_url": report_url(license),
            "in_current_source": report.listed and not license.removed,
            "source_id": "cdss_reports",
            "as_of": license.sources["cdss_reports"]["as_of"],
        }
        for license in both
        for report in sorted(license.reports, key=lambda r: (r.date, r.key), reverse=True)
    ]


def _coverage(both: list[License], changed_on: str | None) -> list[dict]:
    visits = [day for license in both for day in license.visits]
    reports = [report.date for license in both for report in license.reports]
    since = min(visits, default=both[0].as_of)
    window = (
        "The state’s file goes back about 5 years." if visits else "The state’s file lists no visits yet."
    )
    if len(both) > 1:
        window += f" Before {_day(changed_on)}, records belong to the previous license."
    note = "Only reports the state publishes. Its counts can include more visits."
    return [
        {"source": "cdss", "since": since, "note": window},
        {"source": "cdss_reports", "since": min(reports, default=since), "note": note},
    ]


# Report card ------------------------------------------------------------------------


def _tiles(both: list[License], fines: list[Report], changed_on: str | None, misses: dict) -> list[dict]:
    counts = [license.counts() for license in both]
    visits = sum(license.count("Total Visits") for license in both)
    tiles = []
    if len(both) > 1:
        tiles.append(
            _tile(
                "owner-change",
                "Owner change",
                _month(changed_on),
                "new license",
                "The numbers here count both licenses.",
                ("info", "New license"),
                ["cdss"],
            )
            | {"miss": misses.get("owner-change")}
        )

    total = sum(c["allegations"] for c in counts)
    upheld, unproven, false = (sum(c[key] for c in counts) for key in ("upheld", "not_proven", "false"))
    if total:
        verdict = f"From {_many(sum(c['complaint_visits'] for c in counts), 'complaint visit')}."
        if unproven:
            verdict += f" Couldn’t be proven either way: {unproven}."
        if false:
            verdict += f" Found false: {false}."
        chart = {
            "caption": f"What the state decided on {_many(total, 'allegation')}",
            "unit": "allegations",
            "rows": [
                {"label": label, "value": value, "display": str(value)}
                for label, value in (("Upheld", upheld), ("Not proven", unproven), ("Found false", false))
            ],
        }
        badge = ("serious", "Complaints upheld") if upheld else ("plain", "None upheld")
        tile = _tile(
            "complaints", "Complaints", f"{upheld} of {total}", "allegations upheld", verdict, badge, ["cdss"]
        )
        tiles.append(tile | {"chart": chart})
    else:
        verdict = "The state’s file lists no complaint allegations."
        badge = ("plain", "None on record")
        tiles.append(_tile("complaints", "Complaints", "0", "allegations", verdict, badge, ["cdss"]))

    type_a, type_b = sum(c["type_a"] for c in counts), sum(c["type_b"] for c in counts)
    if type_a:
        badge = ("serious", "Serious problem")
    elif type_b:
        badge = ("caution", "Minor problems")
    else:
        badge = ("good", "No citations") if visits else ("plain", "No visits yet")
    verdict = f"Less serious (Type B) citations: {type_b}." if visits else "The state lists no visits yet."
    label = f"serious (Type A) citation{'' if type_a == 1 else 's'}"
    tiles.append(
        _tile("serious-citations", "Serious citations", str(type_a), label, verdict, badge, ["cdss"])
    )

    if fines:
        last = max(report.date for report in fines)
        appealed = sum(report.appealed for report in fines)
        tile = _tile(
            "fines",
            "Fines",
            str(len(fines)),
            f"state report{'' if len(fines) == 1 else 's'} with a fine",
            f"The latest was in {_month(last)}."
            + (f" Reports with citations under appeal: {appealed}." if appealed else ""),
            ("serious", "Fined"),
            ["cdss_reports"],
        )
        tiles.append(tile | {"details": "A fine can change on appeal."})
    return [tile | {"as_of": both[0].as_of} for tile in tiles + _yearly(both)]


def _yearly(both: list[License]) -> list[dict]:
    """Yearly inspections by date, each with the citations from the visits that finished it."""
    yearly: list[tuple[str, int, int, bool]] = []
    reports = (
        report for license in both for report in license.reports if report.type == "annual" and report.listed
    )
    for report in sorted(reports, key=lambda r: (r.date, r.continued, r.key)):
        day, type_a, type_b, fined = report.date, report.cited("type_a"), report.cited("type_b"), report.fined
        if report.continued and yearly:
            day, more_a, more_b, more_fined = yearly.pop()
            type_a, type_b, fined = type_a + more_a, type_b + more_b, fined or more_fined
        yearly.append((day, type_a, type_b, fined))
    if not yearly:
        return []
    clean = sum(not (type_a or type_b) for _, type_a, type_b, _ in yearly)
    last, type_a, type_b, _ = yearly[-1]
    found = [
        _many(type_a, "serious (Type A) citation") if type_a else None,
        _many(type_b, "Type B citation") if type_b else None,
    ]
    if any(inspection[1] for inspection in yearly):
        badge = ("serious", "Serious problem")
    elif clean < len(yearly):
        badge = ("caution", "Minor problems")
    else:
        badge = ("serious", "Fined") if any(fined for *_, fined in yearly) else ("good", "No citations")
    tile = _tile(
        "yearly-inspections",
        "Yearly inspections",
        f"{clean} of {len(yearly)}",
        "published reports with no citations",
        f"The latest, in {_month(last)}, gave {' and '.join(filter(None, found)) or 'no citations'}.",
        badge,
        ["cdss_reports"],
    )
    if len(yearly) > 1 and clean < len(yearly):
        rows = [
            {"label": f"{date.fromisoformat(day):%b %Y}", "value": a + b, "display": str(a + b)}
            for day, a, b, _ in yearly[-6:]
        ]
        tile["chart"] = {"caption": "Citations per yearly inspection", "unit": "citations", "rows": rows}
    return [tile]


def _tile(
    id: str, heading: str, number: str, label: str, verdict: str, badge: tuple[str, str], sources: list[str]
) -> dict:
    return {
        "id": id,
        "title": heading,
        "number": number,
        "number_label": label,
        "verdict": verdict,
        "badge": {"tone": badge[0], "text": badge[1]},
        "details": None,
        "miss": None,
        "chart": None,
        "source_ids": sources,
    }


# Who the license lets it care for ------------------------------------------------------

_WORDS = "ONE TWO THREE FOUR FIVE SIX SEVEN EIGHT NINE TEN ELEVEN TWELVE".split()
_N = rf"(?<![\d/#.-])(\d{{1,3}}|{'|'.join(_WORDS)})(?![\d/.-])\b\)?"
_NO = re.compile(r"\b(?:NO|NOT|NONE|CANNOT|EXCEPT|WITHOUT|DENIED|EXPIRED)\b")
_DATE = re.compile(
    r"\b(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*\.? \d{1,2}(?:ST|ND|RD|TH)?,? ?\d{4}\b"
)
_ROOM = re.compile(r"\b(?:BED)?(?:ROOMS?|RMS?|BRS?)\b|#")


def _care(home: License) -> dict:
    detail = home.detail["FacilityDetail"]
    served = " ".join(detail.get(f"CLIENTSERVED{n}") or "" for n in range(1, 7))
    text = " ".join(f"{detail.get('COMMENTS') or ''} {detail.get('COMMENTS2') or ''}".upper().split())
    text = _DATE.sub("", text)  # "HOSPICE WAIVER EFFECTIVE MARCH 5, 2019" is not for 5
    clauses = re.split(r"[.;]\s*", text)
    people = r"(?: OF WHOM| RESIDENTS?| CLIENTS?| ELDERLY| TOTAL| MAY| CAN| BE| ARE)*"
    hospice = _allowed(clauses, "HOSPICE", rf"HOSPICE[^\d#]*?{_N}", home.capacity)
    return {
        "dementia": "DEMENTIA" in served,
        "hospice": hospice or ("HOSPICE" in served or None),
        "nonambulatory": _allowed(
            clauses, r"NON-? ?AMBULATORY", rf"{_N}{people} NON-? ?AMBULATORY", home.capacity
        ),
        "bedridden": _allowed(clauses, "BEDRIDDEN", rf"{_N}{people} BEDRIDDEN", home.capacity),
        "note": None,
    }


def _allowed(clauses: list[str], word: str, number: str, capacity: int | None) -> int | bool | None:
    """A number only if the text gives a single one for the whole home. True: yes, but not how many."""
    found: set[int] = set()
    mentioned = False
    for clause in clauses:
        if not re.search(word, clause) or _NO.search(clause):
            continue
        mentioned = True
        for match in re.finditer(number, clause):
            if _ROOM.search(clause[: match.end()]):
                continue  # "BEDROOMS 2 AND 4 APPROVED FOR 1 NON-AMBULATORY EACH"
            value = int(match[1]) if match[1].isdigit() else _WORDS.index(match[1]) + 1
            if 0 < value <= (capacity or 0):
                found.add(value)
    return found.pop() if len(found) == 1 else mentioned or None


# Text ----------------------------------------------------------------------------------

_SMALL = set("a an and at by for in of on or the to".split())
_KEEP = set(
    "II III IV VI VII VIII IX XI XII XIII LLC LLP LP RCFE CCRC USA AAA UPMC VA OC NE NW SE SW".split()
)
_SHORT = set("ST DR LN CT RD BLVD PKWY HWY MT SR JR MR MRS MS PL LTD FT SQ TR CTR MGT MGMT GRP PTRS".split())


def title(text: str) -> str:
    """'ATRIA AT FOSTER SQUARE' -> 'Atria at Foster Square'. Words not all in capitals stay as they are."""
    text = re.sub(r"^(.+?), ?THE$", r"THE \1", " ".join(text.split()), flags=re.IGNORECASE)

    def word(match: re.Match) -> str:
        found = match[0]
        if found != found.upper() or found in _KEEP or len(found) == 1:
            return found
        if found.lower() in _SMALL and match.start():
            return found.lower()
        if re.search(r"\d", found):
            return found.lower() if re.fullmatch(r"\d+(?:ST|ND|RD|TH)", found) else found
        if len(found) <= 3 and not re.search("[AEIOUY]", found) and found not in _SHORT:
            return found  # initials
        parts = re.split("(['’`])", found)
        if len(parts) == 3 and len(parts[0]) == 1:  # O'BRIEN
            return f"{parts[0]}’{parts[2].capitalize()}"
        name = "".join("’" if part in "'’`" else part.lower() for part in parts)
        if re.match(r"mc[^aeiou\W]?[aeiou]\w{2}", name):  # MCDONALD
            return f"Mc{name[2:].capitalize()}"
        return name[:1].upper() + name[1:]

    return re.sub(r"[^\W_]+(?:['’`][^\W_]+)*", word, text)


def _iso(day: str) -> str:
    month, number, year = day.strip().split("/")
    return f"{year}-{int(month):02}-{int(number):02}"


def _day(iso: str) -> str:
    return f"{date.fromisoformat(iso).day} {_month(iso)}"


def _month(iso: str) -> str:
    return f"{date.fromisoformat(iso):%B %Y}"


def _many(count: int, noun: str) -> str:
    return f"{count} {noun}{'' if count == 1 else 's'}"
