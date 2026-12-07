"""The fixed rules for what people write: contact details, names, health details, profanity and ads.

No rule looks at how negative a text is. A hit only holds the text for the owner, so these lean
toward catching too much, but they must let a harsh, clean complaint through. Anything subtler
(a name that is also a word, a threat) is left to the model in jobs/review_checks.py.

Reasons are the removal_reason values in migrations/app/0001_init.sql.
"""

import re
import unicodedata
from collections.abc import Iterable, Mapping
from pathlib import Path

WORDLISTS = Path(__file__).parent / "wordlists"


def _words(name: str) -> list[str]:
    lines = (WORDLISTS / f"{name}.txt").read_text(encoding="utf-8").splitlines()
    return [line.strip() for line in lines if line.strip() and not line.startswith("#")]


def _any_of(phrases: Iterable[str]) -> str:
    """A pattern for any of these words or phrases. Longest first, so "lewy body" wins over "lewy"."""
    ordered = sorted(phrases, key=len, reverse=True)
    return "|".join(re.escape(phrase).replace(r"\ ", r"\s+") for phrase in ordered)


# Every pattern has bounded repeats and check() squeezes spaces, so no text can make one run for minutes.
MAX_CHARS = 10_000

# Contact details --------------------------------------------------------------------

_DIGIT = r"(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|\d)"
_GAP = r"[\s./_·-]{0,3}"
_PHONE = re.compile(
    rf"(?<![\d$])(?:\+?1{_GAP})?\(?\d{{3}}\)?{_GAP}\d{{3}}{_GAP}\d{{4}}(?!\d)"
    r"|(?<![\d$.,-])\d{3}[.-]\d{4}(?![\d-])"
    rf"|\b{_DIGIT}(?:[\s,.-]{{1,3}}{_DIGIT}){{6}}\b",  # six five zero, five five five...
    re.IGNORECASE,
)
# The second half only in small letters: "They neglected her.Care was terrible."
_TLD = r"(?:com|net|org|edu|gov|info|biz|example|(?-i:io|co|us|me|care|health))"
_MAIL_HOST = r"(?:gmail|yahoo|hotmail|outlook|icloud|aol)"
_EMAIL = re.compile(
    rf"[\w+-] ?(?:@|[(\[]at[)\]]) ?[\w-]{{1,64}}(?:\.\w{{2}}| ?(?:\.|[(\[]dot[)\]]|dot) ?{_TLD}\b)"
    rf"|[\w+-] at (?:[\w-]{{1,64}} ?(?:[(\[]dot[)\]]|dot)|{_MAIL_HOST} ?\.) ?{_TLD}\b"
    r"|(?<!\w)@[a-z]\w{2,}",  # a social media handle
    re.IGNORECASE,
)
_STREET = r"(?:street|st|avenue|ave|boulevard|blvd|road|rd|lane|ln)"
_STREET_OR_WORD = r"(?:Drive|Dr|Way|Court|Ct|Place|Pl|Circle|Cir|Terrace|Ter|Parkway|Pkwy|Highway|Hwy|Real)"
_NOT_STREET = (
    r"(?!(?:the|this|that|a|one|in|on|of|to|from|down|up|way|and|people|residents|night|minutes?)\b)"
)
_ADDRESS = re.compile(
    # "1420 oak grove avenue", but not "20 people in the street"
    rf"(?i:\b\d{{2,6}}\s(?:[nsew]\.?\s)?(?:{_NOT_STREET}[\w'.]{{1,30}}\s){{1,3}}{_STREET}\b)"
    # "12 Elm Way" and "5 Elm St", but not "20 minute drive"
    rf"|\b\d{{1,6}}\s(?:[NSEW]\.?\s)?(?:[A-Z][a-z']{{1,30}}\s){{1,3}}(?:{_STREET_OR_WORD}|(?i:{_STREET}))\b"
    r"|(?i:\bp\.?\s?o\.?\sbox\s\d)"
)

# Ads --------------------------------------------------------------------------------

_LINK = re.compile(rf"https?:|\bwww\.|[\w-]{{2}}\.{_TLD}\b", re.IGNORECASE)
_ADS = _words("ads")

# Names ------------------------------------------------------------------------------

_FIRST_NAMES = frozenset(_words("first_names"))
_KIN = (
    r"mom|mommy|mother|mama|dad|daddy|father|papa|husband|wife|spouse|partner|granny|nana"
    r"|grandma|grandpa|grandmother|grandfather"
    r"|aunt|auntie|uncle|sister|brother|son|daughter|cousin|parents?|stepmother|stepfather|roommate"
)
_ROLES = (
    r"nurse|caregiver|carer|aide|cna|lvn|rn|doctor|therapist"
    r"|administrator|director|manager|supervisor|owner|resident"
)
# Not all capitals (THE NURSE NEVER CAME), and not I've or I'd.
_NAME = r"(?!I')[A-Z]'?[A-Z]?[a-z]+"
_TITLED = re.compile(
    rf"\b(?i:mrs?|ms|dr)\b\.?[ \t]+(?P<title>{_NAME})"
    rf"|\bMiss[ \t]+(?P<miss>{_NAME})"
    r"|\b(?i:mrs?)\b\.?[ \t]+(?P<lower>[A-Za-z]{2,})"
    rf"|\b(?i:{_ROLES}|{_KIN})[ \t]+(?P<role>{_NAME})"
    rf"|\b(?i:named|name is|name was|name's)[ \t]+(?P<named>{_NAME})"
)
# "dr patel" and "DR. PATEL", but only where a name is likely: at the start of a clause or after one of
# these words. "Her primary dr ignored us" is a doctor with no name.
_DOCTOR = re.compile(
    r"(?:(?:^|[.!?,;:(\n]) ?|\b(?:for|by|with|from|to|told|asked|saw|see|named|is|was) )"
    r"dr\b\.? ([a-z]{2,})(?![a-z]|'t\b)",  # not "dr didn't", but "dr muñoz"
    re.IGNORECASE,
)
_NOT_DOCTORS = frozenset(
    """
    appointment appointments office offices order orders visit visits note notes near multiple several twice
    immediately today tomorrow yesterday says refuses ignores lied gave took saw
    made kept wrote put ran hung quit
    """.split()
)
# Capitalised words that can follow "nurse" or "my mother" without being a name.
_NOT_NAMES = frozenset(
    """
    monday tuesday wednesday thursday friday saturday sunday january february march april may june july
    august september october november december christmas thanksgiving easter
    medicare medi medicaid medical kaiser covid hospice hospital
    manager practitioner supervisor director assistant aide aides station staff nurse nurses doctor
    mom mother dad father grandma grandpa husband wife sister brother god
    i he she it we you they his her our my your their its him them us me this that these those there here
    a an the and or but so if as at by for from in into of off on out over to up with without about
    after before during since until when while where why how who what which because then than
    is was are were be been am has had have did do does will would could should can cannot might must
    no not none nobody nothing never always also again almost already both each even every everyone
    everything just maybe most many more much now nor once one only other please some still such sometimes
    too very yes yet all any another get got gets went go goes came come comes said says told lied left let
    """.split()
)
# San Jose, Santa Rosa, St. Joseph, Loma Linda.
_PLACE_BEFORE = frozenset("san santa st saint loma yorba".split())
# First names that are also California towns: "in Tracy", "near Guadalupe", "Tracy, CA".
_TOWNS = frozenset(["tracy", "guadalupe"])
_TOWN_BEFORE = frozenset(["in", "near", "outside"])
_TOWN_AFTER = frozenset(["ca", "california", "location", "area"])
_HOME_WORDS = frozenset(
    "home homes house care center centre villa manor place lodge living residence residences gardens garden"
    " terrace hospital healthcare rehabilitation rehab nursing senior seniors assisted guest board".split()
)
_WORD = re.compile(r"[^\W\d_]+(?:'[^\W\d_]+)*")

# Health -----------------------------------------------------------------------------
# A diagnosis or a medicine, in a sentence about one person. What happened in their care (a fall,
# a bedsore, an infection) is the review itself, and stays: "Say 'after a fall', not a diagnosis."

# In small letters "aids" is mostly hearing aids, or aides misspelled. So only "he has aids" at the
# end of a clause, or after words about an illness.
_AIDS = (
    rf"(?:{_KIN}|he|she|i|who|resident|patient|man|woman)\s+(?:has|had|have|got)\s+aids"
    r"(?=\s*(?:[,;:)]|-|$|(?:and|but|so|because|since|too|now)\b))"
    r"|(?:diagnosed|living|lives|lived|sick|ill)\s+with\s+aids"
    r"|(?:suffers|suffering|suffered|died|dying|die)\s+(?:from|of)\s+aids"
)
_HEALTH = re.compile(
    r"(?P<general>\b(?:residents|patients|people|those|others|seniors)\s+(?:living\s+)?(?:with|who\s+ha(?:ve|d))\s+)?"
    rf"\b(?:{_any_of(_words('health'))}|(?<!hearing )(?<!nurse )(?-i:AIDS)|{_AIDS})\b(?:'s)?"
    r"(?!\s+(?:unit|units|wing|ward|floor|care|program|training|patients|residents|section|side|building|area)\b)",
    re.IGNORECASE,
)
_PERSON = re.compile(
    rf"\b(?:{_KIN}|he|him|his|she|her|hers)\b|\bI(?:'m|'ve| am| have| had| was| take| need)\b|\bmy\b",
    re.IGNORECASE,
)

# Profanity --------------------------------------------------------------------------

_PROFANITY = _words("profanity")
_LEET = str.maketrans("@$!1034", "asiioea")
_SPACED = re.compile(r"(?<!\w)\w(?:[ ._-]\w){2,}(?!\w)")


def check(
    text: str,
    slug: str,
    *,
    own_name: bool = False,
    max_links: int = 0,
    extra_words: Mapping[str, list[str]] | None = None,
) -> set[str]:
    """Why this text can't be published as it is. Empty when it can. "too_long" is also possible.

    `own_name`: this is the name the writer chose to show, so a name is fine.
    """
    if len(text) > MAX_CHARS:
        return {"too_long"}
    extra = extra_words or {}
    text = unicodedata.normalize("NFKC", text)
    text = "".join(char for char in text if unicodedata.category(char) != "Cf")  # invisible characters
    text = text.translate({ord("’"): "'", ord("‘"): "'", ord("–"): "-", ord("—"): " - ", ord("‑"): "-"})

    text = re.sub(r"[^\S\n]+", " ", re.sub(r"\s*\n\s*", "\n", text))

    found = set()
    if _PHONE.search(text) or _EMAIL.search(text) or _ADDRESS.search(text):
        found.add("personal_info")
    if len(_LINK.findall(text)) > max_links or _has_phrase(text, [*_ADS, *extra.get("ads", [])]):
        found.add("spam_ads")
    if _has_profanity(text, [*_PROFANITY, *extra.get("profanity", [])]):
        found.add("profanity")
    if not own_name and _has_name(text, slug):
        found.add("names")
    if not own_name and _has_health_detail(text):
        found.add("health_details")
    return found


def _has_phrase(text: str, phrases: list[str]) -> bool:
    return re.search(rf"\b(?:{_any_of(phrases)})\b", text, re.IGNORECASE) is not None


def _has_name(text: str, slug: str) -> bool:
    for match in _TITLED.finditer(text):
        if match[match.lastgroup].lower() not in _NOT_NAMES:
            return True
    for match in _DOCTOR.finditer(text):
        word = match[1].lower()
        # "dr refused", "dr not listening"
        if word not in _NOT_NAMES | _NOT_DOCTORS and not word.endswith(("ed", "ing")):
            return True
    folded = unicodedata.normalize("NFKD", text.lower())  # josé is in the list as jose
    words = _WORD.findall("".join(char for char in folded if not unicodedata.combining(char)))
    slug_words = slug.split("-")
    for i, word in enumerate(words):
        if word.removesuffix("'s").removesuffix("'") not in _FIRST_NAMES:
            continue
        if i and words[i - 1] in _PLACE_BEFORE:
            continue
        if word in _TOWNS and _is_town(words, i):
            continue
        if not _in_facility_name(words, i, slug_words):
            return True
    return False


def _is_town(words: list[str], i: int) -> bool:
    before, after = words[max(i - 2, 0) : i], words[i + 1 : i + 2]
    return (
        not _TOWN_BEFORE.isdisjoint(before[-1:])
        or not _TOWN_AFTER.isdisjoint(after)
        or before == ["lady", "of"]  # Our Lady of Guadalupe
    )


def _in_facility_name(words: list[str], i: int, slug: list[str]) -> bool:
    """Whether word i is in a run of words from the facility's own name, such as "Janie's Home".

    The run needs a word like "home": many small homes are named after a person.
    """
    plain = [word.replace("'", "") for word in words[max(i - 6, 0) : i + 7]]
    at = min(i, 6)
    for j, slug_word in enumerate(slug):
        if slug_word != plain[at]:
            continue
        start = end = 0
        while start < min(at, j) and plain[at - start - 1] == slug[j - start - 1]:
            start += 1
        while (
            at + end + 1 < len(plain) and j + end + 1 < len(slug) and plain[at + end + 1] == slug[j + end + 1]
        ):
            end += 1
        if _HOME_WORDS.intersection(slug[j - start : j + end + 1]):
            return True
    return False


def _has_health_detail(text: str) -> bool:
    for sentence in re.split(r"[.!?\n]+", text):
        if _PERSON.search(sentence) and any(not match["general"] for match in _HEALTH.finditer(sentence)):
            return True
    return False


def _has_profanity(text: str, words: list[str]) -> bool:
    # A listed word ending in * also matches longer words.
    listed = re.compile("|".join(re.escape(word).replace(r"\*", r"\w*") for word in words), re.IGNORECASE)
    lower = text.lower()
    tokens = re.findall(r"[\w@$!*#]+", lower)
    tokens += [re.sub(r"[ ._-]", "", spaced) for spaced in _SPACED.findall(lower)]  # f u c k
    for token in tokens:
        token = re.sub(r"(\w)\1{2,}", r"\1", token.rstrip("!"))  # fuuuck
        if listed.fullmatch(token) or listed.fullmatch(token.translate(_LEET)):
            return True
        if re.search(r"\w[*#]+\w", token) and _fits_masked(token, words):
            return True
    return False


def _fits_masked(token: str, words: list[str]) -> bool:
    """f**k: each * or # stands for one letter."""
    masked = re.compile("".join("." if char in "*#" else re.escape(char) for char in token))
    for word in words:
        stem = word.removesuffix("*")
        if masked.fullmatch(stem):
            return True
        if word.endswith("*") and len(token) > len(stem) and _fits_masked(token[: len(stem)], [stem]):
            return True
    return False
