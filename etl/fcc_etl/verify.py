"""Checks every summary in code before anything is published. No AI, no network.

Each item must pass all of CHECKS. When the code can't tell, the item fails: the page then shows the
state's own text, which is never wrong.

`verify_pending(db)` checks every 'pending' summary. A summary passes when at least one of its items does,
and only items whose "check" is 'passed' may be published. `bottom_line` is NULL unless it passed too.

Allegations get no AI text at all. The page builders take them from `complaint_items(sentences)`.
"""

import json
import math
import re
import sqlite3
from collections import Counter
from collections.abc import Iterable, Iterator, Sequence
from datetime import UTC, datetime

CHECKS = ("cited", "verbatim", "numbers", "placement", "outcome", "no_names", "no_diagnoses")


# Allegations ------------------------------------------------------------------------
#
# A state complaint report holds one or more of these forms. Citations are on pages of their own.
#
#   ALLEGATION(S):
#   Staff hit a resident
#   Meals are served cold
#   INVESTIGATION FINDINGS:
#   ... free text ...
#   Unsubstantiated              <- the result for this form's allegations
#
# Code can't reliably tell which allegation a sentence of the free text is about, or whether other words for
# the result are right. A mistake there is a false claim about a home. So no AI text about an allegation is
# ever published: complaint_items() builds it from the state's own lines. In a complaint report, AI text may
# only cover a citation.

UPHELD, NOT_PROVEN, UNFOUNDED = RESULTS = ("substantiated", "unsubstantiated", "unfounded")
ENDINGS = {
    UPHELD: "The state found that this was true.",
    NOT_PROVEN: "The state could not prove it.",
    UNFOUNDED: "The state found that this was not true.",
    None: "Result not listed.",
}
NOT_UPHELD = re.compile(
    r"un-?\s?sub|insub|\bunable\b[^.]*\bsubstantiated|(?:\b(?:not|never|neither)|cannot|n['’]t)\s+(?:\w+\s+){0,4}substantiated",  # noqa: E501
    re.IGNORECASE,
)
CITATION = re.compile("Type [AB]")
ABOUT_COMPLAINT = re.compile("alleg|complain|reporting party", re.IGNORECASE)
"""Reports without a complaint form can discuss a complaint too. AI text could repeat the claim as a fact."""


def _result(text: str) -> str | None:
    """What the sentence says the state decided. None: nothing."""
    if "unfounded" in text.lower():
        return UNFOUNDED
    if NOT_UPHELD.search(text):
        return NOT_PROVEN
    return UPHELD if "substantiated" in text.lower() else None


class Form:
    def __init__(self) -> None:
        self.allegations: list[str] = []  # sentence ids
        self.result: str | None = None  # the id of its result line
        self.said: set[str] = set()  # every result its lines and text give


class Document:
    """A report: its complaint forms, and the sentences of each citation."""

    def __init__(self, sentences: Sequence[dict], body: str = ""):
        self.body = body
        self.sentences: dict[str, str] = {sentence["id"]: sentence["text"] for sentence in sentences}
        self.people = _people(self.sentences.values())
        self.forms: list[Form] = []
        self.citations: dict[str, int] = {}
        """In a complaint report, the number of the citation a sentence is part of."""
        section, number = "", 0
        for key, text in self.sentences.items():
            if text == "ALLEGATION(S):":
                section = "list"
                self.forms.append(Form())
            elif not self.forms:
                continue
            elif text in ("INVESTIGATION FINDINGS:", "NARRATIVE"):
                section = "findings"
            elif text.startswith("DEFICIENCY INFORMATION"):
                section = "citations"
            elif section == "list":
                self.forms[-1].allegations.append(key)
            elif section == "findings":
                if result := _result(text):
                    self.forms[-1].said.add(result)
                if text.lower() in RESULTS:
                    self.forms[-1].result = key
            elif CITATION.fullmatch(text):
                section = "citation"
                number += 1
            elif text.startswith("SUPERVISORS NAME"):  # the end of the page
                section = "citations"
            elif section == "citation":
                self.citations[key] = number

    def placed(self, allegation: str | None, cited: Sequence[str]) -> bool:
        """Whether this is not about an allegation: in a complaint report, all of it is from one citation."""
        if allegation is not None or any(
            ABOUT_COMPLAINT.search(self.sentences.get(key, "")) for key in cited
        ):
            return False
        citations = {self.citations.get(key) for key in cited}
        return not self.forms or (len(citations) == 1 and None not in citations)


def complaint_items(sentences: Sequence[dict]) -> list[dict]:
    """One item per allegation, for the page builders: `plain`, `quotes` and `outcome`. No AI.

    `outcome` is substantiated, unsubstantiated or unfounded. It is None if the form gives no result, or if
    its text also gives another one.
    """
    document = Document(sentences)
    items = []
    for form in document.forms:
        outcome = document.sentences[form.result].lower() if form.result and len(form.said) == 1 else None
        for key in form.allegations:
            allegation = document.sentences[key].strip(" -–•*.")
            if not allegation:
                continue
            cited = [key, form.result] if outcome else [key]
            items.append(
                {
                    "plain": f'Someone complained: "{allegation}". {ENDINGS[outcome]}',
                    "quotes": [{"sentence_id": k, "text": document.sentences[k]} for k in cited],
                    "outcome": outcome,
                }
            )
    return items


FOUND = re.compile(
    r"(?:The state|The inspector|Inspectors) found (?!no\b|nothing\b|not\b)(?:that )?", re.IGNORECASE
)
CLEAN = re.compile(
    r"(?:The state|The inspector|Inspectors) found no (?:problems|violations)\.?", re.IGNORECASE
)
SAYS_CLEAN = re.compile(r"\bno\b[^.]*\b(?:deficienc|citation|violation)", re.IGNORECASE)
VERDICT = re.compile(
    r"\b(?:true|untrue|prov(?:e|ed|en|es)|unproven|proof|evidence|\w*substantiat\w*|unfounded|found|determined"
    r"|upheld|guilty|allegations?|alleged|complain\w*|accus\w*|happen\w*|nothing wrong|no problems?)\b"
    r"|\b(?:not|never|no|without)\b[^.]*\b(?:cited|citations?|fined|fines?|violations?|penalt\w+)\b",
    re.IGNORECASE,
)


def outcome_ok(plain: str, document: Document, quotes: Iterable[str]) -> bool:
    """AI text gives no verdict, except that a report which says so found no problems."""
    if CLEAN.fullmatch(plain.strip()):
        cited = any(CITATION.fullmatch(text) for text in document.sentences.values())
        return not document.forms and not cited and any(SAYS_CLEAN.search(quote) for quote in quotes)
    return not VERDICT.search(FOUND.sub("", plain))


# Numbers, dates and money -----------------------------------------------------------

_MONTHS = "January February March April May June July August September October November December".split()
_MONTH = r"(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b\.?"  # noqa: E501
_YEAR = r"(?:19|20)\d\d"
_DAY = r"\d{1,2}(?:st|nd|rd|th)?(?![\w:]|[,.]\d)"
_UNITS = (
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen"
    " seventeen eighteen nineteen"
).split()
_TENS = dict(
    zip("twenty thirty forty fifty sixty seventy eighty ninety".split(), range(20, 100, 10), strict=True)
)
_WORDS = {word: value for value, word in enumerate(_UNITS)} | _TENS | {"once": 1, "twice": 2}
_TIMES = {"dozen": 12, "hundred": 100, "thousand": 1000, "million": 1_000_000}
_ORDINALS = {
    word: value
    for value, word in enumerate(
        "first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth".split(), 1
    )
}
_DIGITS = r"\d+(?:,\d{3})*(?:\.\d+)?"
_WORD = rf"(?:{'|'.join(sorted([*_WORDS, *_TIMES], key=len, reverse=True))})\b"
_AND = r"(?:(?<=hundred)|(?<=thousand)|(?<=million))[ ]and[ ]"
_AMOUNT = rf"(?:{_DIGITS}(?:[ -](?:{'|'.join(_TIMES)})\b)?|\b{_WORD})(?:(?:[ -]|{_AND}){_WORD})*"

TOKEN = re.compile(
    rf"""
    (?P<skip>(?i:\bCOVID[ -]?19\b|\b(?:no|each|every|that|this|another)[ ]one\b|\bone[ ]another\b|\bone[ ]of\b
      |\bat[ ]first\b|\bfirst[ ]aid\b))
  | (?P<iso>\b{_YEAR}-\d\d-\d\d\b)
  | (?P<slash>(?<![\w/])\d{{1,2}}(?:/\d{{1,2}}(?:/(?:\d{{4}}|\d\d))?|-\d{{1,2}}-(?:\d{{4}}|\d\d))(?![\w/]))
  | (?P<month>\b(?:{_DAY}[ ](?:of[ ])?)?(?:{_MONTH}(?:[ ]{_DAY})?(?:,?[ ]{_YEAR}\b)?
      |May(?:[ ]{_DAY}(?:,?[ ]{_YEAR}\b)?|,?[ ]{_YEAR}\b)
      |(?<=[\w,;][ ])May\b))
  | (?P<time>(?i:\b\d{{1,2}}(?::\d\d)?\s?[ap]\.?m\b\.?)|\b\d{{1,2}}:\d\d\b)
  | (?P<money>\$\s?{_DIGITS}(?i:[ ](?:thousand|million)\b)?|(?i:(?<![\w.]){_AMOUNT}[ ]dollars?\b))
  | (?P<percent>(?i:(?<![\w.]){_AMOUNT}[ ]?(?:%|percent\b)))
  | (?P<ordinal>(?i:\b\d+(?:st|nd|rd|th)\b|\b(?:{"|".join(_ORDINALS)})\b))
  | (?P<year>(?<![\w.]){_YEAR}(?!\w|[,.]\d))
  | (?P<number>(?i:(?<![\w.]){_AMOUNT}(?:x\b|(?!\w))))
  | (?P<literal>(?i:\b(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|half|double|triple|quarter|hundreds
      |thousands|millions|dozens|\w+teenth|\w+tieth|hundredth)\b))
    """,
    re.VERBOSE,
)
# "Resident 1" and "#1" are codes for people. They must not back up a "1" or a "one".
PERSON_CODE = re.compile(
    r"#\s*\d+|\b(?:resident|staff|witness|client|individual|person|administrator)s?\s*#?\s*\d+\b",
    re.IGNORECASE,
)

type Figure = tuple


def _value(text: str) -> float:
    """NaN, which equals nothing, for words that don't make one number ("five two-hour checks")."""
    total = group = 0.0
    room = math.inf  # the next word must be smaller
    for part in re.findall(r"[a-z]+|[\d,.]*\d", text.lower()):
        if part in ("thousand", "million"):
            total += (group or 1) * _TIMES[part]
            group, room = 0, 1000
        elif part in _TIMES:
            group = (group or 1) * _TIMES[part]
            room = 100 if part == "hundred" else 0
        elif part[0].isdigit():
            group, room = float(part.replace(",", "")), 0
        elif part in _WORDS:
            value = _WORDS[part]
            if value >= room:
                return math.nan
            group += value
            room = 10 if value >= 20 else 0
    return total + group


def _date(year: str | None, month: int | None, day: str | None) -> Figure:
    number = int(year) if year else None
    if number is not None and number < 100:
        number += 2000 if number < 70 else 1900
    return "date", number, month, int(day) if day else None


def _figure(kind: str, text: str) -> Figure:
    if kind == "iso":
        year, month, day = text.split("-")
        return _date(year, int(month), day)
    if kind == "slash":
        month, day, year = (*re.split("[/-]", text), None)[:3]
        # "24/7" is not a date.
        return _date(year, int(month), day) if 1 <= int(month) <= 12 else ("literal", text)
    if kind == "month":
        name = re.search("[A-Z][a-z]+", text)[0]
        month = next(n for n, full in enumerate(_MONTHS, 1) if full.startswith(name[:3]))
        year = re.search(rf"\b{_YEAR}\b", text)
        day = re.search(r"\b\d{1,2}(?!\d)", text)
        return _date(year and year[0], month, day and day[0])
    if kind == "year":
        return _date(text, None, None)
    if kind == "time":
        hour, *minute = re.findall(r"\d+", text)
        half = re.search("[ap]", text.lower())
        return "time", int(hour), int(minute[0]) if minute else 0, half and half[0]
    if kind == "ordinal":
        return kind, _ORDINALS.get(text.lower()) or int(re.match(r"\d+", text)[0])
    return kind, text.lower() if kind == "literal" else _value(text)


def figures(text: str) -> Iterator[Figure]:
    """Every number, date, time and amount, in one form however it is written."""
    for match in TOKEN.finditer(text):
        if match.lastgroup != "skip":
            yield _figure(match.lastgroup, match[0])


def _backs(source: Figure, claim: Figure) -> bool:
    """The claim may say less than the source ("October" for 10/19/22), never more."""
    return source[0] == claim[0] and all(c is None or c == s for s, c in zip(source, claim, strict=True))


def numbers_match(plain: str, quotes: Iterable[str]) -> bool:
    if re.search(r"\d", TOKEN.sub(" ", plain)):  # a number we can't read
        return False
    found = [figure for quote in quotes for figure in figures(PERSON_CODE.sub(" ", quote))]
    return all(any(_backs(source, claim) for source in found) for claim in figures(plain))


# Banned words -------------------------------------------------------------------------

# Capitalised words plain English needs. Short words in capitals (CPR, TV) are fine too.
CAPITALS = set(
    "January February March April May June July August September October November December Monday Tuesday"
    " Wednesday Thursday Friday Saturday Sunday Type Class California State Department Ombudsman Medicare"
    " Medicaid Medi-Cal English Spanish Christmas Thanksgiving Easter COVID-19 Covid Covid-19 Title Section"
    " Administrator Executive Director Nurse Licensee Group Home Staff Resident Residents"
    " Care Child Code Community Daily Date Days Dental Living Maintenance Medical Number Request".split()
)
NAME_LABEL = re.compile(
    r"(?:ADMINISTRATOR|MET WITH|SUPERVISORS? NAME|LICENSING EVALUATOR NAME|LICENSEE)\w*:(.*)"
)
NAME_AFTER_ROLE = re.compile(
    r"\b(?:LPAs?|Analysts?|Evaluator|and|with|[Aa]dministrator|[Dd]irector|[Mm]anager|[Nn]urse|[Ss]upervisor"
    r"|[Ll]icensee|[Cc]aregiver|[Rr]esident|Dr|Mrs?|Ms)\b[\s,.()]*((?:[A-Z][a-z]+\b ?){1,3})"
)
CAPITAL = re.compile(r"\b(?=[^\W\d_a-zß-öø-ÿ])\w[\w-]*")
START = re.compile(r"(?:^|[.?!:]|\n)[\s\"'“”‘’()]*$")
CODE = re.compile(r"\b[A-Z]{1,3}-?\d+\b")

# Not here: COVID, flu, scabies and the like. Those are outbreaks a family needs to know about.
DIAGNOSES = re.compile(
    r"""\b(?i:alzheimer|parkinson|dementia(?![ -](?:care|unit|training|program))|cancer|tumou?r|leukemia
    |lymphoma
    |diabet|stroke|cerebr|aneurysm|epilep|seizure|schizo|bipolar|psychosis|psychotic|ptsd|post-traumatic
    |depressi(?:on|ve)|anxiety\ disorder|autis|down\ syndrome|hiv\b|hepatitis|cirrhosis|tuberculosis|pneumonia
    |sepsis|uti\b|utis\b|urinary\ tract|mrsa|c\.?\ diff|copd|emphysema|asthma|hypertension
    |high\ blood\ pressure
    |heart\ (?:attack|failure|disease)|(?:kidney|renal|liver|lung)\ (?:failure|disease)|multiple\ sclerosis
    |huntington|arthritis|osteoporosis|herpes|shingles|syphilis|ana?emia|delirium|alcoholi|addict|obes
    |mental\ illness|mentally\ ill|terminal(?:ly)?\ ill|diagnos)|\b(?:AIDS|ALS|CHF|TBI)\b""",
    re.VERBOSE,
)


def _people(sentences: Iterable[str]) -> set[str]:
    """Names of staff and inspectors in the report. Not a word that is also used without a capital."""
    sentences = list(sentences)
    names = set()
    for text in sentences:
        if label := NAME_LABEL.match(text):
            names |= {word.capitalize() for word in re.findall(r"[^\W\d_]+", label[1])}
        for match in NAME_AFTER_ROLE.finditer(text):
            names |= set(match[1].split())
    lower = set(re.findall(r"\b[a-z]+\b", " ".join(sentences)))
    for pair in re.findall(r"\b([A-Z][a-z]+) ([A-Z][a-z]+)\b", "\n".join(sentences)):  # first and last name
        if lower.isdisjoint(word.lower() for word in pair):
            names |= set(pair)
    return {name for name in names if name.lower() not in lower} - CAPITALS


def has_name(plain: str, people: set[str]) -> bool:
    """A model has no reason to use capitals inside a sentence, except for CAPITALS."""
    if CODE.search(re.sub(r"(?i)\bcovid[ -]?19\b", "", plain)):
        return True
    for match in CAPITAL.finditer(plain):
        word = match[0]
        if word.capitalize() in people:
            return True
        if word in CAPITALS or (word.isupper() and len(word) <= 5):
            continue
        if not START.search(plain[: match.start()]):
            return True
    return False


# Putting it together ------------------------------------------------------------------


def check_item(
    document: Document, plain: str, allegation: str | None, quotes: Sequence[tuple[str, str]]
) -> dict[str, bool]:
    """`quotes` holds (sentence id, quote text)."""
    cited, texts = [key for key, _ in quotes], [text for _, text in quotes]
    return {
        "cited": bool(quotes) and all(key in document.sentences for key, _ in quotes),
        "verbatim": all(
            text == document.sentences.get(key) and text in document.body for key, text in quotes
        ),
        "numbers": numbers_match(plain, texts),
        "placement": document.placed(allegation, cited),
        "outcome": outcome_ok(plain, document, texts),
        "no_names": not has_name(plain, document.people),
        "no_diagnoses": not DIAGNOSES.search(plain),
    }


def _dump(checks: dict[str, bool], **first: str) -> str:
    rows = [{"name": name, "passed": passed} for name, passed in checks.items()]
    rows[0] |= first
    return json.dumps(rows, ensure_ascii=False)


def verify_summary(db: sqlite3.Connection, summary: sqlite3.Row) -> Counter:
    """Saves the result of every check. Returns counts: items passed and failed, and each failed check."""
    row = db.execute(
        "SELECT sentences, text_body FROM source_documents WHERE id = ?", (summary["document_id"],)
    ).fetchone()
    document = Document(json.loads(row["sentences"]), row["text_body"])
    results, quoted = [], []
    for item in db.execute("SELECT * FROM summary_items WHERE summary_id = ?", (summary["id"],)).fetchall():
        quotes = db.execute(
            "SELECT sentence_id, quote_text FROM summary_quotes WHERE summary_item_id = ? ORDER BY rowid",
            (item["id"],),
        ).fetchall()
        quotes = [tuple(quote) for quote in quotes]
        results.append((item["id"], check_item(document, item["plain_text"], item["allegation"], quotes)))
        quoted.append([text for _, text in quotes])
    passed = [all(checks.values()) for _, checks in results]

    # The bottom line has no quotes of its own. It sums up the items, so all of them must hold, and its
    # numbers must come from a single one. A complaint report's would be about the allegations.
    line = summary["bottom_line"]
    line_ok = bool(line) and not document.forms and all(passed)
    line_ok = line_ok and any(
        numbers_match(line, quotes) and outcome_ok(line, document, quotes) for quotes in quoted
    )
    line_ok = line_ok and not has_name(line, document.people) and not DIAGNOSES.search(line)

    with db:
        saved = db.execute(
            "UPDATE summaries SET status = ?, checks = ?, bottom_line = ?, checked_at = ?"
            " WHERE id = ? AND status = 'pending'",
            (
                "passed" if any(passed) else "failed",
                _dump({"bottom_line": line_ok}, **({} if line_ok else {"removed": line or ""})),
                line if line_ok else None,
                datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
                summary["id"],
            ),
        )
        if not saved.rowcount:  # replaced by a newer summary in the meantime
            return Counter()
        db.executemany(
            'UPDATE summary_items SET "check" = ?, checks = ? WHERE id = ?',
            [("passed" if all(c.values()) else "failed", _dump(c), item_id) for item_id, c in results],
        )
        if any(passed):  # one passed summary per document
            db.execute(
                "UPDATE summaries SET status = 'superseded'"
                " WHERE document_id = ? AND id <> ? AND status = 'passed'",
                (summary["document_id"], summary["id"]),
            )
    counts = Counter(name for _, checks in results for name, ok in checks.items() if not ok)
    return counts + Counter(passed=sum(passed), failed=len(passed) - sum(passed))


def verify_pending(db: sqlite3.Connection) -> Counter:
    counts: Counter = Counter()
    for (summary_id,) in db.execute(
        "SELECT id FROM summaries WHERE status = 'pending' ORDER BY id"
    ).fetchall():
        summary = db.execute("SELECT * FROM summaries WHERE id = ?", (summary_id,)).fetchone()
        counts += verify_summary(db, summary)
    return counts
