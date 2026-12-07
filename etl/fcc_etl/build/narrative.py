"""Plain-English text for a facility page, from fixed templates.

No AI, so the same record always gives the same text.

Fill in the rest of the FacilityPage first (contracts/pages.schema.json): this reads record, coverage,
owner_change, license, certs, care, cost, capacity and status. It finds these staffing rows by label:
"Registered nurse", "Total nursing", "Weekend total", and any with "turnover" or "temp" in it.

Rules that keep it fair:
- A gap in our data is never called clean. "No fines" needs a coverage row for the source that lists fines.
- A finding that left Medicare's file with its whole inspection still counts. That inspection's source_id must
  be cms_archive. If Medicare still lists the inspection, the finding was withdrawn and is left out.
  Two surveys on one day are the same inspection only if their type and complaint flag match too.
- Every number in a text must be in the facts it cites, or build_narrative raises.
"""

import re
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date
from decimal import Decimal

HARM = set("GHI")
DANGER = set("JKL")  # immediate jeopardy: serious harm happened or was likely
HOURS_ROWS = {
    "Registered nurse": "Registered-nurse time",
    "Total nursing": "Nursing time",
    "Weekend total": "Weekend nursing time",
}

_NUMBER = re.compile(r"\d+(?:,\d{3})*(?:\.\d+)?")


@dataclass(frozen=True)
class Narrative:
    bottom_line: dict
    know: list[dict]
    """Always 3."""
    misses: dict[str, dict]
    """What other sites miss, by tile: state-fines, inspections, owner-change."""
    faq: list[dict]
    headline: str
    headline_kind: str
    claims: list[tuple[str, list[str]]]
    """Every text with the facts behind it, for a number check."""


@dataclass(frozen=True)
class _Know:
    lead: str
    text: str | None
    anchor: str
    question: str
    facts: list
    concern: bool = True
    """Goes in the bottom line."""


def _survey(inspection: dict) -> tuple[str, str, bool]:
    return inspection["date"], inspection["type"], inspection["complaint"]


def unsupported_numbers(text: str, facts: Iterable[str]) -> list[str]:
    """The numbers in text that none of the facts contain. 60,000 equals 60000.0, and 05 equals 5."""
    known = {_decimal(n) for fact in facts for n in _NUMBER.findall(fact)}
    return [n for n in _NUMBER.findall(text) if _decimal(n) not in known]


def build_narrative(page: dict) -> Narrative:
    home = _Snf(page) if page["kind"] == "snf" else _Rcfe(page)
    claims: list[tuple[str, list[str]]] = []

    def checked(text: str, facts: list) -> str:
        lines = [line for fact in facts for line in _lines(fact)]
        if bad := unsupported_numbers(text, lines):
            raise ValueError(f"{page['slug']}: {', '.join(bad)} not in the record: {text}")
        claims.append((text, lines))
        return text

    know = [*home.status(), *home.know()]
    # One per section first, so the 3 cover different parts of the record. basics() has enough for any home.
    first = [k for i, k in enumerate(know) if k.anchor not in {other.anchor for other in know[:i]}]
    ranked = [*first, *(k for k in know if k not in first), *home.basics()]

    text, facts = home.intro()
    concerns = [k for k in ranked if k.concern][:2]
    if concerns:
        text = " ".join([text, *(k.lead for k in concerns)])
        facts = [*facts, *(fact for k in concerns for fact in k.facts)]
    elif clean := home.clean():
        text, facts = f"{text} {clean[0]}", [*facts, *clean[1]]

    headline, kind, headline_facts = home.headline()
    return Narrative(
        bottom_line={"text": checked(text, facts), **home.cite(facts)},
        know=[
            {
                "lead": checked(k.lead, k.facts),
                "text": k.text and checked(k.text, k.facts),
                "anchor": k.anchor,
                "question": checked(k.question, k.facts),
                **home.cite(k.facts),
            }
            for k in ranked[:3]
        ],
        misses={
            tile: {
                "text": checked(text, facts),
                "source_id": facts[0]["source_id"],
                "as_of": facts[0]["as_of"],
            }
            for tile, text, facts in home.misses()
        },
        faq=[{"q": q, "a": checked(a, facts), **home.cite(facts)} for q, a, facts in home.faq()],
        headline=checked(headline, headline_facts),
        headline_kind=kind,
        claims=claims,
    )


class _Home:
    license_anchor: str

    def __init__(self, page: dict):
        self.page = page
        self.record = page["record"]
        self.certs = page["certs"]
        self.identity = page["identity"]
        self.change = page["owner_change"]
        self.covered = {c["source"]: c for c in page["coverage"]}

    def cite(self, facts: list) -> dict:
        """The sources behind the facts, and the newest of their dates."""
        dated = [f for f in facts if isinstance(f, dict) and "source_id" in f] or [self.identity]
        return {
            "source_ids": list(dict.fromkeys(f["source_id"] for f in dated)),
            "as_of": max(f["as_of"] for f in dated),
        }

    def status(self) -> list[_Know]:
        """What changes everything else on the page: a closed, pending or new license."""
        status, change, found = self.page["status"], self.change, []
        if status == "closed":
            closed = self.page["closed_on"]
            found.append(
                _Know(
                    f"This license closed in {_month(closed)}." if closed else "This license is closed.",
                    "The home now has a new license." if change and change["role"] == "previous" else None,
                    self.license_anchor,
                    "Who runs this place now, and what changed for residents?",
                    [self.identity, closed],
                )
            )
        elif status in ("pending", "probation"):
            words = "still pending" if status == "pending" else "on probation"
            question = f"Your license is {words}. Why, and what happens next?"
            found.append(
                _Know(f"Its license is {words}.", None, self.license_anchor, question, [self.identity])
            )
        if change and change["role"] == "new":
            found.append(
                _Know(
                    f"The license changed on {_day(change['date'])}.",
                    "Records before then belong to the previous license.",
                    self.license_anchor,
                    f"The license changed in {_month(change['date'])}. "
                    "What changed for residents: fees, staff, contracts?",
                    [change],
                )
            )
        return found

    def status_headline(self) -> tuple[str, str, list] | None:
        status, closed = self.page["status"], self.page["closed_on"]
        if status == "closed":
            return f"License closed {_month(closed)}" if closed else "License closed", "info", [closed]
        if status == "probation":
            return "License on probation", "serious", []
        return None

    def price(self) -> _Know:
        listed = _whole(self.page["cost"]["listed_charge"], "amount")
        question = "What would we pay in total, with every fee? Can I have it in writing?"
        if listed:
            lead = f"Its listed charge was {_usd(listed['amount'])} a day in {listed['year']}."
            return _Know(
                lead, "That isn’t the price anyone pays.", "price", question, [listed], concern=False
            )
        return _Know("Its price isn’t public.", "You have to ask.", "price", question, [], concern=False)

    def owner_miss(self) -> list[tuple[str, str, list]]:
        if not self.change or self.change["role"] != "new":
            return []
        old = self.change["other_citations"]
        counts = [
            _count(old["upheld"], "upheld allegation") if old["upheld"] else None,
            _count(old["type_a"], "serious (Type A) citation") if old["type_a"] else None,
            _count(old["type_b"], "Type B citation") if old["type_b"] else None,
        ]
        counts = [c for c in counts if c]
        text = f"New license since {_month(self.change['date'])}."
        if counts:
            text += f" The previous license has {_and(counts)}."
        else:
            text += " Older records are under the previous license."
        return [("owner-change", text, [self.change])]


class _Snf(_Home):
    license_anchor = "r-owner"

    def __init__(self, page: dict):
        super().__init__(page)
        self.medicaid = "Medi-Cal" if page["state"] == "ca" else "Medicaid"
        self.has_federal = "cms" in self.covered
        self.has_state = "cdph" in self.covered
        fines = [
            _whole(f, "amount") for f in self.record["fines"] if f["kind"] == "payment_denial" or f["amount"]
        ]
        self.state_fines = [f for f in fines if f["source"] == "state" and f["kind"] == "fine"]
        self.federal_fines = [f for f in fines if f["source"] == "federal" and f["kind"] == "fine"]
        self.denials = sorted((f for f in fines if f["kind"] == "payment_denial"), key=lambda f: f["issued"])
        grave = [f for f in self.state_fines if f["class"] in ("A", "AA")]
        self.grave_fine = max(
            grave, key=lambda f: (f["class"] == "AA", f["amount"], f["issued"], f["id"]), default=None
        )

        federal = [i for i in self.record["inspections"] if i["type"] != "state"]
        listed = {
            _survey(i)
            for i in federal
            if i["source_id"] == "cms" or any(f["in_current_source"] for f in i["findings"])
        }
        self.inspections = sorted(
            (
                i
                | {
                    "findings": [
                        f for f in i["findings"] if f["in_current_source"] or _survey(i) not in listed
                    ]
                }
                for i in federal
            ),
            key=lambda i: (i["date"], i["id"]),
        )
        self.routine = [i for i in self.inspections if i["type"] == "federal" and not i["complaint"]]
        self.harm = [
            i | {"findings": [f]}
            for i in self.inspections
            for f in sorted(i["findings"], key=lambda f: f["severity"] or "")
            if f["severity"] in HARM | DANGER
        ]
        """Each harm or danger finding inside its inspection, the newest last."""

    def intro(self) -> tuple[str, list]:
        beds = self.page["capacity"]
        text, facts = (f"A {beds}-bed nursing home" if beds else "A nursing home"), [self.identity, beds]
        strengths = []
        if nurse := next((r for r in self._staff_rows() if r["label"] == "Registered nurse"), None):
            if nurse["state"] and nurse["value"] >= 1.1 * nurse["state"]:
                strengths.append("high registered-nurse time")
                facts.append(nurse)
        rehab = self._rehab()
        if rehab and rehab["verdict"] == "better":
            strengths.append("good rehab results")
            facts.append(rehab)
        return text + (f" with {_and(strengths)}." if strengths else "."), facts

    def clean(self) -> tuple[str, list] | None:
        if not self.has_federal or not self.routine or self.record["fines"] or self.harm:
            return None
        fines = "no fines" if self.has_state else "no federal fines"
        return f"The records on this page show no resident harmed and {fines}.", self._fine_sources()

    def headline(self) -> tuple[str, str, list]:
        if status := self.status_headline():
            return status
        if fine := self.grave_fine:
            appealed = ", appealed" if fine["status"] == "appealed" else ""
            return f"{_usd(fine['amount'])} state fine{appealed} ({_mon(fine['issued'])})", "serious", [fine]
        if self.harm:
            last = self.harm[-1]
            what = "Immediate danger found" if _is_danger(last) else "Resident harmed"
            return f"{what} ({_mon(last['date'])})", "serious", [last]
        for fines, who in ((self.state_fines, "state"), (self.federal_fines, "federal")):
            if fines:
                total = _total(fines)
                text = f"{_count(len(fines), f'{who} fine')}: {_usd(total)}"
                return text, "serious" if self.denials else "caution", [len(fines), total, *fines]
        if self.denials:
            last = self.denials[-1]
            return f"Medicare denied payment ({_mon(last['issued'])})", "serious", [last]
        if not self.has_federal:
            return "No inspection record yet", "plain", []
        return "No fines found" if self.has_state else "No federal fines", "good", self._fine_sources()

    def know(self) -> list[_Know]:
        found = [self._fine_know() if self.grave_fine else None, self._harm_know()]
        if not self.grave_fine:
            found.append(self._fine_know())
        found += [self._rehab_know("worse"), self._repeat_know()]
        if self.certs["medicaid"] is False:
            found.append(
                _Know(
                    f"It doesn’t take {self.medicaid}.",
                    f"If a stay gets long and savings run out, {self.medicaid} can’t pay for care here.",
                    "price",
                    "What happens if my parent needs to stay longer than Medicare pays for?",
                    [self.certs],
                )
            )
        found += [self._staff_know(), self._rehab_know("better")]
        return [k for k in found if k]

    def basics(self) -> list[_Know]:
        used = {k.anchor for k in [*self.status(), *self.know()]}
        question = "Can I see your latest inspection report?"
        if self.routine:
            last = self.routine[-1]
            count = len(last["findings"])
            harm = ", none with harm" if count and not any(i["id"] == last["id"] for i in self.harm) else ""
            when, what = _month(last["date"]), _count(count, "finding")
            lead = f"The last routine inspection, in {when}, had {what}{harm}."
            inspection = _Know(lead, None, "r-inspect", question, [last, count], concern=False)
        else:
            lead = "We have no routine inspection for it yet."
            inspection = _Know(lead, None, "r-inspect", question, [], concern=False)

        rows = self._staff_rows()
        total = next((r for r in rows if r["label"] == "Total nursing"), None)
        staff = _Know(
            f"Nursing time is {total['display']} hours per resident per day."
            if total
            else "We have no nursing-hours figure for it.",
            f"The state figure is {_figure(total['state'])}." if total and total["state"] else None,
            "r-staff",
            "How many nurses and aides are here on a weekend night?",
            [total] if total else [],
            concern=False,
        )
        return [k for k in (inspection, staff, self.price()) if k.anchor not in used]

    def misses(self) -> list[tuple[str, str, list]]:
        found = self.owner_miss()
        if self.state_fines:
            total = _total(self.state_fines)
            appealed = sum(f["status"] == "appealed" for f in self.state_fines)
            text = f"State fines: {_usd(total)} ({self._span(self.state_fines)})."
            if appealed:
                text += f" Under appeal: {appealed}."
            text += " Medicare’s site doesn’t show California state fines."
            found.append(("state-fines", text, [*self.state_fines, total, appealed]))

        gone = [
            i | {"findings": old}
            for i in self.inspections
            if (old := [f for f in i["findings"] if not f["in_current_source"]])
        ]
        harm = [i for i in self.harm if not i["findings"][0]["in_current_source"]]
        if harm:
            last = harm[-1]
            what = "Immediate-danger finding" if _is_danger(last) else "Harm-level finding"
            text = f"{what}, {_mon(last['date'])}: dropped from Medicare’s current data. We keep the history."
            found.append(("inspections", text, [last]))
        elif gone:
            count = sum(len(i["findings"]) for i in gone)
            text = (
                f"{_count(count, 'older finding')} dropped from Medicare’s current data. We keep the history."
            )
            found.append(("inspections", text, [*reversed(gone), count]))
        return found

    def faq(self) -> list[tuple[str, str, list]]:
        found = []
        if self.certs["medicaid"] is not None:
            found.append(self._medicaid_answer())
        if harm := self._harm_answer():
            found.append(harm)
        if self.has_federal:
            found.append(self._fined_answer())
        owners = [o for o in self.record["owners"][:2] if o["percent"] is None]
        if owners:
            answer = " ".join(_sentence(f"{o['role']}: {o['name']}") for o in owners)
            found.append(("Who owns it?", answer, owners))
        if self.page["status"] != "closed" and self.page["phone"]:
            phone = self.page["phone"]
            answer = f"That isn’t public. Call the home at {phone}, and ask for the daily rate in writing."
            found.append(("Is there a bed open now?", answer, [self.identity, phone]))
        return found

    def _harm_answer(self) -> tuple[str, str, list] | None:
        parts, facts, fine = [], [], self.grave_fine
        # A plain yes needs actual harm. Immediate danger can be found before anyone is hurt, and an
        # appealed fine can still change.
        harmed = any(i["findings"][0]["severity"] in HARM for i in self.harm) or any(
            f["class"] == "AA" and f["status"] != "appealed" for f in self.state_fines
        )
        if self.harm:
            last, count = self.harm[-1], len(self.harm)
            more = f"The records on this page have {count} findings of harm or immediate danger."
            since, later = self._since_harm(last)
            parts += [self._harm_lead(last), more if count > 1 else None, since]
            facts += [last, count, *later]
        if fine:
            parts += [self._grave_lead(fine), _class_meaning(fine), _appeal([fine])]
            facts.append(fine)
        if not parts:
            if not self.has_federal or not self.routine:
                return None
            first = self.inspections[0]
            since = _month(first["date"])
            parts = [f"Not in the federal inspections on this page, which go back to {since}."]
            facts = [first]
        return "Has a resident been harmed here?", _join("Yes" if harmed else None, *parts), facts

    @staticmethod
    def _grave_lead(fine: dict) -> str:
        amount, month = _usd(fine["amount"]), _month(fine["issued"])
        return f"The state fined it {amount} (Class {fine['class']}) in {month}."

    def _medicaid_answer(self) -> tuple[str, str, list]:
        question, money, facts = f"Does it take {self.medicaid}?", self.record["money"], [self.certs]
        if not self.certs["medicaid"]:
            only = " Medicare lists it as taking Medicare only." if self.certs["medicare"] else ""
            return question, f"No.{only}", facts
        answer = f"Yes. It takes Medicare and {self.medicaid}." if self.certs["medicare"] else "Yes."
        if money and money["payer_mix"]:
            mix = ", ".join(f"{p['label']} {_figure(p['percent'])}%" for p in money["payer_mix"])
            answer += f" Who paid for its resident days in {money['year']}: {mix}."
            facts = [*facts, money["year"], *money["payer_mix"]]
        return question, answer, facts

    def _fined_answer(self) -> tuple[str, str, list]:
        parts, facts = [], self._fine_sources()
        if self.state_fines:
            text, more = self._fined("The state", self.state_fines)
            parts.append(text)
            facts = [*facts, *more]
            if appealed := sum(f["status"] == "appealed" for f in self.state_fines):
                parts.append(f"Under appeal: {appealed}.")
                facts = [*facts, appealed]
        elif self.has_state:
            parts.append("We found no state fines.")
        else:
            parts.append("We don’t have its state fines.")
        if self.federal_fines:
            text, more = self._fined("Medicare", self.federal_fines)
            parts.append(text)
            facts = [*facts, *more]
        else:
            parts.append("Medicare lists no federal fines.")
        if self.denials:
            parts.append(f"Medicare denied it payment in {_month(self.denials[-1]['issued'])}.")
            facts = [*facts, self.denials[-1]]
        return "Has it been fined?", " ".join(parts), facts

    def _fine_know(self) -> _Know | None:
        if fine := self.grave_fine:
            amount, month = _usd(fine["amount"]), _month(fine["issued"])
            return _Know(
                self._grave_lead(fine),
                _join(_class_meaning(fine), fine["reason"], _appeal([fine])),
                "r-fines",
                f"The state fined you {amount} in {month}. What went wrong, and what have you fixed since?",
                [fine],
            )
        for who, fines in (("The state", self.state_fines), ("Medicare", self.federal_fines)):
            if not fines:
                continue
            lead, facts = self._fined(who, fines)
            last = max(fines, key=lambda f: (f["issued"], f["id"]))
            month = _month(last["issued"])
            reason = last["reason"]
            if reason and len(fines) > 1:
                reason = f"The latest, in {month}: {reason}"
            times = f"{len(fines)} times, most recently" if len(fines) > 1 else _usd(last["amount"])
            question = f"{who} fined you {times} in {month}. What went wrong, and what have you fixed since?"
            return _Know(lead, _join(reason, _appeal(fines)), "r-fines", question, facts)
        if self.denials:
            last = self.denials[-1]
            month = _month(last["issued"])
            question = (
                f"Medicare denied you payment in {month}. What went wrong, and what have you fixed since?"
            )
            return _Know(f"Medicare denied it payment in {month}.", None, "r-fines", question, [last])
        return None

    def _harm_know(self) -> _Know | None:
        if not self.harm:
            return None
        last, count = self.harm[-1], len(self.harm)
        since, facts = self._since_harm(last)
        rule = last["findings"][0]["tag_text"]
        more = (
            f"The records on this page have {count} findings of harm or immediate danger."
            if count > 1
            else None
        )
        what = "residents were in immediate danger" if _is_danger(last) else "a resident was harmed"
        return _Know(
            self._harm_lead(last),
            _join(rule and f"The rule it broke: {rule}", more, since),
            "r-inspect",
            f"In {_month(last['date'])} inspectors found {what}. What happened, and what did you change?",
            [last, count, *facts],
        )

    def _harm_lead(self, inspection: dict) -> str:
        what = "residents were in immediate danger" if _is_danger(inspection) else "a resident was harmed"
        return f"In {_month(inspection['date'])}, inspectors found {what}."

    def _since_harm(self, last: dict) -> tuple[str | None, list]:
        later = [i for i in self.routine if i["date"] > last["date"]]
        if not later:
            return None, []
        if len(later) == 1:
            return "The routine inspection since then found no harm.", later
        return f"The {len(later)} routine inspections since then found no harm.", [*later, len(later)]

    def _repeat_know(self) -> _Know | None:
        """The same rule broken at each of the last 3 routine inspections."""
        last3 = self.routine[-3:]
        if len(last3) < 3:
            return None
        tags = set.intersection(*({f["tag"] for f in i["findings"] if f["tag"]} for i in last3))
        repeats = [f for f in last3[-1]["findings"] if f["tag"] in tags and f["tag_text"]]
        if not repeats:
            return None
        worst = max(repeats, key=lambda f: (f["severity"] or "", f["tag"]))
        return _Know(
            "The last 3 routine inspections all found the same kind of problem.",
            f"The rule it broke: {_sentence(worst['tag_text'])}",
            "r-inspect",
            "Your last 3 routine inspections found the same kind of problem. What’s different now?",
            [*({**i, "findings": [f for f in i["findings"] if f["tag"] == worst["tag"]]} for i in last3), 3],
        )

    def _rehab(self) -> dict | None:
        """A measure Medicare rated: a worse one if any, so a good one never hides it."""
        rows = [
            r for r in (self.record["rehab"] or {"rows": []})["rows"] if r["verdict"] in ("worse", "better")
        ]
        return next((r for r in rows if r["verdict"] == "worse"), rows[0] if rows else None)

    def _rehab_know(self, verdict: str) -> _Know | None:
        row = self._rehab()
        if not row or row["verdict"] != verdict:
            return None
        measure = row["label"][0].lower() + row["label"][1:]
        unit = "%" if row["unit"] == "%" else ""
        rated = f"{verdict} than the national rate on this rehab measure: {measure}."
        if re.search(r"\bhome\b|community", measure):
            question = "What’s the plan to get my parent home, and when does it start?"
        else:
            ask = "What have you changed?" if verdict == "worse" else "How do you do it?"
            question = f"Medicare rates you {rated} {ask}"
        return _Know(
            f"Medicare rates it {rated}",
            f"{row['display']}, compared with {_figure(row['us'])}{unit} nationally." if row["us"] else None,
            "r-rehab",
            question,
            [row],
            concern=verdict == "worse",
        )

    def _staff_rows(self) -> list[dict]:
        rows = (self.record["staffing"] or {"rows": []})["rows"]
        return [r for r in rows if r["value"] is not None]

    def _staff_know(self) -> _Know | None:
        """The weakest staffing figure: 10% or more short, or 10 points over for turnover and temps."""
        gaps = []
        for row in self._staff_rows():
            if not row["state"]:
                continue
            if row["label"] in HOURS_ROWS:
                gaps.append((1 - row["value"] / row["state"], row))
            elif row["unit"] == "%" and re.search(r"turnover|\btemp\b", row["label"], re.IGNORECASE):
                gaps.append(((row["value"] - row["state"]) / 100, row))
        gap, row = max(gaps, key=lambda g: g[0], default=(0, None))
        if row is None or gap < 0.1:
            return None
        unit = "%" if row["unit"] == "%" else ""
        hours = "" if unit else " hours per resident per day"
        side = "higher" if unit else "lower"
        name = HOURS_ROWS.get(row["label"], row["label"])
        return _Know(
            f"{name} is {side} than the state figure.",
            f"{row['display']}{hours} ({row['period']}), compared with {_figure(row['state'])}{unit}.",
            "r-staff",
            f"{name} was {row['display']}{hours} ({row['period']}). What is it today?",
            [row],
        )

    def _fine_sources(self) -> list[dict]:
        """What "no fines" rests on: the sources we checked."""
        dates = {s["id"]: s["as_of"] for s in self.page["sources"]}
        ids = [s for s in ("cdph", "cms") if s in self.covered and s in dates]
        return [{"source_id": s, "as_of": dates[s]} for s in ids]

    @staticmethod
    def _fined(who: str, fines: list[dict]) -> tuple[str, list]:
        if len(fines) == 1:
            return f"{who} fined it {_usd(fines[0]['amount'])} in {_month(fines[0]['issued'])}.", fines
        total = _total(fines)
        return f"{who} fined it {len(fines)} times, {_usd(total)} in total.", [*fines, len(fines), total]

    @staticmethod
    def _span(fines: list[dict]) -> str:
        first, last = _mon(min(f["issued"] for f in fines)), _mon(max(f["issued"] for f in fines))
        return first if first == last else f"{first} to {last}"


class _Rcfe(_Home):
    license_anchor = "r-license"

    def __init__(self, page: dict):
        super().__init__(page)
        own = self.record["citations"]
        old = self.change["other_citations"] if self.change and self.change["role"] == "new" else None
        self.counts = [c for c in (own, old) if c]
        # Both licenses always count: a new one starts empty, and an old one must not hide a bad new one.
        self.where = {
            c["license"]: " on the previous license" if c is old else " on its current license" if old else ""
            for c in self.counts
        }
        self.reports = sorted(
            (r for r in self.record["rcfe_reports"] if r["in_current_source"]),
            key=lambda r: (r["date"], r["id"]),
        )
        self.fined = [_whole(r, "fine_amount") for r in self.reports if r["fine_amount"]]

    def intro(self) -> tuple[str, list]:
        size, care = self.page["capacity"], self.page["care"]
        text, facts = "An assisted living home", [self.identity, size]
        if size:
            text += f" licensed for {_count(size, 'resident')}"
        if care and care["dementia"]:
            text += ", including people with dementia"
            facts.append(care)
        return f"{text}.", facts

    def clean(self) -> tuple[str, list] | None:
        if (
            self.fined
            or not self.counts
            or any(c["upheld"] != 0 or c["type_a"] or c["type_b"] for c in self.counts)
        ):
            return None
        return "The state’s record shows no citations and no upheld complaints.", self.counts

    def headline(self) -> tuple[str, str, list]:
        if status := self.status_headline():
            return status
        if not self.counts:
            return "No state record yet", "plain", []
        if serious := [c for c in self.counts if c["upheld"] or c["type_a"]]:
            return "; ".join(self._short(c) for c in serious), "serious", serious
        if self.fined:
            return f"Fined by the state ({_mon(self.fined[-1]['date'])})", "serious", [self.fined[-1]]
        if minor := [c for c in self.counts if c["type_b"]]:
            return "; ".join(self._short(c) for c in minor), "caution", minor
        if all(c["allegations"] == 0 for c in self.counts):
            return "No complaints on record", "plain", self.counts
        if all(c["upheld"] == 0 for c in self.counts):
            return "No complaints upheld", "plain", self.counts
        return "No citations on record", "plain", self.counts

    def _short(self, counts: dict) -> str:
        """The bigger of upheld allegations and serious citations, or else the Type B ones."""
        upheld, type_a = counts["upheld"] or 0, counts["type_a"]
        if upheld and upheld >= type_a:
            text = f"{_count(upheld, 'allegation')} upheld"
        elif type_a:
            text = _count(type_a, "serious citation")
        else:
            text = _count(counts["type_b"], "Type B citation")
        return text + (" (old license)" if "previous" in self.where[counts["license"]] else "")

    def _upheld(self) -> tuple[str, list] | None:
        upheld = [c for c in self.counts if c["upheld"]]
        parts = []
        for c in upheld:
            of = f"{c['upheld']} of {c['allegations']}" if c["allegations"] else str(c["upheld"])
            noun = "allegation" if (c["allegations"] or c["upheld"]) == 1 else "allegations"
            parts.append(f"{of} complaint {noun}{self.where[c['license']]}")
        return (f"The state upheld {_and(parts)}.", upheld) if parts else None

    def know(self) -> list[_Know]:
        found = []
        if upheld := self._upheld():
            found.append(
                _Know(
                    upheld[0],
                    "Upheld means the state found enough proof.",
                    "r-complaints",
                    "What changed after the complaints the state upheld?",
                    upheld[1],
                )
            )
        if any(c["type_a"] or c["type_b"] for c in self.counts):
            found.append(self._citation_know())
        if self.fined:
            last = self.fined[-1]
            month, amount = _month(last["date"]), _usd(last["fine_amount"])
            old = (
                self.change
                and last["license"] == self.change["other_license"]
                and self.change["role"] == "new"
            )
            found.append(
                _Know(
                    f"The state fined it {amount} in {month}{' on the previous license' if old else ''}.",
                    "A fine can change on appeal.",
                    "r-reports",
                    f"The state fined you {amount} in {month}. "
                    "What went wrong, and what have you fixed since?",
                    [last],
                )
            )
        return found

    def _citation_know(self) -> _Know:
        cited = [c for c in self.counts if c["type_a"] or c["type_b"]]
        kinds = {c["license"]: "type_a" if c["type_a"] else "type_b" for c in cited}
        names = {"type_a": "serious (Type A) citation", "type_b": "Type B citation"}
        parts = []
        for c in cited:
            kind = kinds[c["license"]]
            parts.append(_count(c[kind], names[kind]) + self.where[c["license"]])
        # Only text that passed the checks, from the newest report that has some.
        report, plain = next(
            (
                (r, item["plain"])
                for r in reversed(self.reports)
                if r["license"] in kinds
                for item in r["items"]
                if item["citation"] == kinds[r["license"]] and item["check"] == "passed"
            ),
            (None, None),
        )
        question = "What did the state cite you for, and what have you fixed since?"
        if report:
            question = f"The state cited you in {_month(report['date'])}. What have you fixed since?"
        return _Know(
            f"The state gave it {_and(parts)}.",
            report and f"From the {_month(report['date'])} report: {_sentence(plain)}",
            "r-reports",
            question,
            [*cited, report] if report else cited,
        )

    def basics(self) -> list[_Know]:
        size = self.page["capacity"]
        used = {k.anchor for k in [*self.status(), *self.know()]}
        license_ = _Know(
            f"It’s licensed for {_count(size, 'resident')}."
            if size
            else "We don’t know how many people it’s licensed for.",
            "Staffing isn’t public for assisted living.",
            "r-license",
            "How many people live here now, and how many staff are here at night?",
            [self.identity, size],
            concern=False,
        )
        clean = self.clean()
        reports = _Know(
            clean[0] if clean else "Read the state’s reports before you visit.",
            None,
            "r-reports",
            "Can I see the state’s latest report on this home?",
            clean[1] if clean else [],
            concern=False,
        )
        return [k for k in (reports, license_, self.price()) if k.anchor not in used]

    def misses(self) -> list[tuple[str, str, list]]:
        return self.owner_miss()

    def faq(self) -> list[tuple[str, str, list]]:
        found, change, care, size = [], self.change, self.page["care"], self.page["capacity"]
        if change and change["role"] == "new":
            when = _month(change["date"])
            answer = f"The license changed in {when}. Older records belong to the previous license."
            found.append(("Why does it have a new license?", answer, [change]))
        if care and care["dementia"] is not None:
            answer = (
                "Yes. Its license lets it care for people with dementia."
                if care["dementia"]
                else "Dementia care isn’t listed on its license. Ask the home."
            )
            found.append(("Does it offer memory care?", answer, [care]))
        if upheld := self._upheld():
            found.append(("Has the state upheld complaints?", f"Yes. {upheld[0]}", upheld[1]))
        elif self.counts and all(c["upheld"] == 0 for c in self.counts):
            found.append(
                ("Has the state upheld complaints?", "Not in the state’s current record.", self.counts)
            )
        if self.certs["alw"]:
            answer = (
                "It’s on the state’s Assisted Living Waiver list, a Medi-Cal program. Ask if it has a place."
            )
            found.append(("Does it take Medi-Cal?", answer, [self.certs]))
        if size:
            answer = f"It’s licensed for {_count(size, 'resident')}."
            if self.page["small_home"]:
                answer += " With so few residents, we keep summaries general so nobody can be identified."
            found.append(("How many people live here?", answer, [self.identity, size]))
        return found


def _lines(fact) -> list[str]:
    """A fact as text lines: each value of a record, or the value itself."""
    if isinstance(fact, dict):
        return [line for key, value in fact.items() if not key.endswith("url") for line in _lines(value)]
    if isinstance(fact, list):
        return [line for value in fact for line in _lines(value)]
    return [] if fact is None else [str(fact)]


def _is_danger(inspection: dict) -> bool:
    return inspection["findings"][0]["severity"] in DANGER


def _class_meaning(fine: dict) -> str:
    if fine["class"] == "AA":
        return "Class AA means the state found the problem caused a resident’s death."
    return "Class A means the state found a danger of death or serious harm."


def _appeal(fines: list[dict]) -> str | None:
    if not any(f["status"] == "appealed" for f in fines):
        return None
    if len(fines) == 1:
        return "The home has appealed, so this can change."
    return "The home has appealed at least part of this, so it can change."


def _join(*parts: str | None) -> str | None:
    return " ".join(_sentence(p) for p in parts if p) or None


def _sentence(text: str) -> str:
    return text if text.endswith((".", "!", "?")) else f"{text}."


def _and(parts: list[str]) -> str:
    return " and ".join([", ".join(parts[:-1]), parts[-1]] if len(parts) > 1 else parts)


def _count(count: int, noun: str) -> str:
    return f"{count} {noun}{'' if count == 1 else 's'}"


def _total(fines: list[dict]) -> float:
    return sum(f["amount"] for f in fines)


def _whole(record: dict | None, key: str) -> dict | None:
    """Pages show whole dollars, so the number check has to see them too."""
    return record | {key: round(record[key])} if record and record[key] is not None else record


def _figure(value: float) -> str:
    """As recorded, so the number check finds it. 59.0 is 59."""
    return str(int(value) if value == int(value) else value)


def _usd(amount: float) -> str:
    return f"${amount:,.0f}"


def _decimal(number: str) -> Decimal:
    return Decimal(number.replace(",", ""))


def _day(iso: str) -> str:
    return f"{date.fromisoformat(iso).day} {_month(iso)}"


def _month(iso: str) -> str:
    return f"{date.fromisoformat(iso):%B %Y}"


def _mon(iso: str) -> str:
    return f"{date.fromisoformat(iso):%b %Y}"
