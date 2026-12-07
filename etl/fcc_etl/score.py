"""Our draft quality score, 0 to 100.

/how-we-score explains this formula to families: change both together.

    Assisted living = 100 - 2 x Type A - 1 x Type B - 3 x upheld - 5 x fines, never below 0

It doesn't adjust for size or for how recent a finding is yet.
Nursing homes have no score until the owner approves a formula.
"""

from dataclasses import dataclass
from typing import Literal

from fcc_etl import config


@dataclass(frozen=True)
class RcfeInputs:
    """Counts for one license over the state's record window. None means we don't know."""

    visits: int | None
    """Every state visit, whether or not it was about a complaint."""
    type_a: int | None
    type_b: int | None
    upheld: int | None
    """Complaint allegations the state upheld: `upheld` in the page contract's LicenseCounts."""
    fines: int | None
    """How many fines, not dollars."""


@dataclass(frozen=True)
class ScoreResult:
    quality: int | None
    """None unless status is 'scored'."""
    status: Literal["scored", "not_enough_data", "not_scored"]
    reasons: list[str]


def score_rcfe(inputs: RcfeInputs) -> ScoreResult:
    parts = [
        (inputs.type_a, 2, "serious (Type A) citation"),
        (inputs.type_b, 1, "Type B citation"),
        (inputs.upheld, 3, "upheld complaint allegation"),
        (inputs.fines, 5, "fine"),
    ]
    if inputs.visits is None or any(count is None for count, _, _ in parts):
        return ScoreResult(
            None, "not_enough_data", ["Part of the state's record is missing, so we can't score it."]
        )
    if inputs.visits < int(config.get("FCC_SCORE_MIN_VISITS", "2")):
        return ScoreResult(
            None, "not_enough_data", [f"The state's record has too few visits to score: {inputs.visits}."]
        )

    quality = max(0, 100 - sum(count * points for count, points, _ in parts))
    reasons = [
        f"{_plural(count, what)}: {_plural(count * points, 'point')} off."
        for count, points, what in parts
        if count
    ]
    return ScoreResult(
        quality, "scored", reasons or ["No citations, upheld complaints or fines in the state's record."]
    )


def score_snf() -> ScoreResult:
    return ScoreResult(None, "not_scored", ["We don't score nursing homes yet."])


def _plural(count: int, noun: str) -> str:
    return f"{count} {noun}{'' if count == 1 else 's'}"
