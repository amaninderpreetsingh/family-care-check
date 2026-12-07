"""Loads the yearly HCAI money reports the owner uploads: the "selected" and "complete" Excel files.

    python -m fcc_etl run hcai

A newer file replaces its own year. Other years stay.
"""

import re
import sqlite3
from collections.abc import Iterable, Iterator
from datetime import datetime
from itertools import chain

from fcc_etl import snapshot, workdb
from fcc_etl.jobs import JobContext, JobResult
from fcc_etl.jobs._uploads import Loaded, process, read_table, replace, text

SOURCE = "hcai"
EXPECTED_DAYS = 730
"""Counted from the end of the year the reports cover (published_date): a year for the next one to end,
and up to a year for HCAI to publish it."""

HANDS_ON = ("RN", "LVN", "NA")
PAYMENT_LINES = range(30, 100)
"""Of page 10.4. Line 100 is the total, and the lines after it are people's pay."""


def number(value: object) -> float | int | None:
    """None for an empty cell or an Excel error."""
    if value is None or isinstance(value, int | float):
        return value
    if not (value := str(value).strip()) or value.startswith("#"):
        return None
    raise ValueError(f"not a number: {value!r}")


def day(value: object) -> str:
    if not isinstance(value, datetime):
        value = datetime.strptime(str(value).strip(), "%m/%d/%Y")
    return value.date().isoformat()


def is_facility(value: object) -> bool:
    return re.fullmatch(r"\d{9}", str(value).strip()) is not None


def selected_report(cells: dict) -> dict:
    """One row of the selected file. Raises KeyError if a column is missing."""

    def get(name: str) -> float | int | None:
        return number(cells[name])

    def add(*names: str) -> float | int | None:
        values = [value for value in map(get, names) if value is not None]
        return sum(values) if values else None

    def per_day(amount: str, days: str) -> float | None:
        amount, days = get(amount) or 0, get(days) or 0
        return amount / days if amount > 0 and days > 0 else None

    # PRDHR is payroll hours only, so temp hours are not part of it. Some homes report hours below 0.
    temp = [get(f"TMP_HR_{job}") or 0 for job in HANDS_ON]
    payroll = [get(f"PRDHR_{job}") or 0 for job in HANDS_ON]
    usable = sum(payroll) > 0 and min(temp + payroll) >= 0

    if not is_facility(cells["FAC_NO"]):
        raise ValueError(f"not a facility number: {cells['FAC_NO']!r}")
    return {
        "hcai_id": str(cells["FAC_NO"]).strip(),
        "period_start": day(cells["BEG_DATE"]),
        "period_end": day(cells["END_DATE"]),
        "name": text(cells["FAC_NAME"]),
        "county": text(cells["COUNTY"]),
        "license_category": text(cells["LIC_CAT"]),
        "comparable": text(cells["COMPARABLE"]),
        "audit_status": text(cells["DATA_IND"]),
        "beds": get("BED_END"),
        "occupancy": get("OCCUP"),
        # Not per DAY_TOTL: subacute days have their own expense column.
        "nursing_cost_per_day": per_day("EXP_SN", "DAY_SN"),
        "registry_share": sum(temp) / sum(payroll + temp) if usable else None,
        "temp_staff_paid": paid if (paid := get("TMP_PD_TOT")) and paid > 0 else None,
        "turnover_pct": get("EMP_TRNOVR"),
        "listed_charge_per_day": per_day("GR_RT_SELF", "DAY_SELF"),
        "operating_margin_pct": get("OP_MARGIN"),
        "net_income": get("NET_INCOME"),
        "care_revenue": get("TOT_HC_REV"),
        "related_facilities": {"Yes": 1, "No": 0}.get(text(cells["RELATED"])),
        "owed_to_related": add("REL_PAY_CR", "REL_PAY_LT"),
        "owed_by_related": add("REL_REC_CR", "REL_REC_LT"),
        "days_total": get("DAY_TOTL"),
        "days_medicare": add("DAYS_MCARE_FFS", "DAYS_MCARE_MGD"),
        "days_medi_cal": add("DAYS_MCAL_FFS", "DAYS_MCAL_MGD"),
        "days_self_pay": get("DAY_SELF"),
        "days_other": add("DAYS_CC_FFS", "DAYS_CC_MGD", "DAY_OTH"),
    }


def complete_reports(rows: Iterable[tuple]) -> Iterator[tuple[str, str, dict]]:
    """Each report's facility number, period end and filled cells, keyed P{page}_C{column}_L{line}.

    The header ends at the first facility number. It is described as 6 rows, but the 2025 file has 5,
    and skipping 6 would drop a home.
    """
    header: dict[str, tuple] = {}
    keys: list[str] = []
    for row in rows:
        if not keys:
            if not is_facility(row[0]):
                header[str(row[1]).strip() if len(row) > 1 else ""] = row[2:]
                continue
            if not {"Page", "Column", "Line"} <= set(header):
                break
            places = zip(header["Page"], header["Column"], header["Line"], strict=True)
            keys = ["P{}_C{}_L{}".format(*map(_place, place)) for place in places]
        if row[0] is not None:
            cells = {key: cell for key, cell in zip(keys, row[2:], strict=False) if cell is not None}
            yield str(row[0]).strip(), day(row[1]), cells
    if "P10.4_C7_L30" not in keys:
        raise ValueError("not HCAI's selected or complete file")


def _place(value: object) -> str:
    return f"{value:g}" if isinstance(value, int | float) else str(value).strip()


def related_payments(cells: dict) -> list[dict]:
    payments = []
    for line in PAYMENT_LINES:
        if amount := number(cells.get(f"P10.4_C7_L{line}")):
            party = text(cells.get(f"P10.4_C1_L{line}"))
            if party and party.upper().startswith("SEE PAGE"):
                party = None
            description = text(cells.get(f"P10.4_C3_L{line}"))
            payments.append({"line": line, "party": party, "description": description, "amount": amount})
    return payments


def load(db: sqlite3.Connection, release_id: int, content: bytes) -> Loaded:
    table = read_table(content)
    first = next(table, ())
    if first[:1] == ("FAC_NO",):
        kind, into = "selected", "hcai_reports"
        try:
            rows = [selected_report(dict(zip(first, row, strict=False))) for row in table if row[0]]
        except KeyError as error:
            raise ValueError(f"no {error} column") from None
    else:
        kind, into = "complete", "hcai_related_payments"
        rows = [
            {"hcai_id": hcai_id, "period_end": period_end, **payment}
            for hcai_id, period_end, cells in complete_reports(chain([first], table))
            for payment in related_payments(cells)
        ]
    years = {int(row["period_end"][:4]) for row in rows}
    if len(years) != 1:
        raise ValueError(f"expected reports for one year, found {sorted(years) or 'none'}")
    year = years.pop()
    rows = [row | {"year": year, "release_id": release_id} for row in rows]
    replace(db, into, rows, where=f"year = {year}")
    homes = len({row["hcai_id"] for row in rows})
    return Loaded(
        label=f"{kind} {year}",
        message=f"HCAI {kind} {year}: {len(rows)} rows for {homes} homes.",
        published_date=max(row["period_end"] for row in rows),
    )


def run(ctx: JobContext, r2=None) -> JobResult:
    """`r2` is for test fakes."""
    db = workdb.connect()
    try:
        return process(db, r2 or snapshot.r2_client(), SOURCE, load)
    finally:
        db.close()
