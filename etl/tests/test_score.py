import pytest

from fcc_etl.score import RcfeInputs, score_rcfe, score_snf


@pytest.fixture(autouse=True)
def threshold(monkeypatch):
    monkeypatch.setenv("FCC_SCORE_MIN_VISITS", "2")


def test_each_kind_of_problem_takes_off_its_own_points_and_gives_a_reason():
    result = score_rcfe(RcfeInputs(visits=9, type_a=1, type_b=2, upheld=3, fines=4))
    assert (result.status, result.quality) == ("scored", 67)  # 100 - 2 - 2 - 9 - 20
    assert result.reasons == [
        "1 serious (Type A) citation: 2 points off.",
        "2 Type B citations: 2 points off.",
        "3 upheld complaint allegations: 9 points off.",
        "4 fines: 20 points off.",
    ]


def test_emerald_scores_88_as_in_the_approved_mock():
    assert score_rcfe(RcfeInputs(visits=3, type_a=4, type_b=4, upheld=0, fines=0)).quality == 88


def test_a_clean_record_scores_100_and_says_why():
    result = score_rcfe(RcfeInputs(visits=2, type_a=0, type_b=0, upheld=0, fines=0))
    assert (result.status, result.quality) == ("scored", 100)
    assert result.reasons == ["No citations, upheld complaints or fines in the state's record."]


def test_the_score_never_goes_below_0():
    assert score_rcfe(RcfeInputs(visits=40, type_a=30, type_b=30, upheld=10, fines=3)).quality == 0


def test_too_few_visits_is_not_enough_data_and_config_sets_how_many(monkeypatch):
    inputs = RcfeInputs(visits=2, type_a=0, type_b=1, upheld=0, fines=0)
    assert score_rcfe(inputs).quality == 99
    monkeypatch.setenv("FCC_SCORE_MIN_VISITS", "3")
    result = score_rcfe(inputs)
    assert (result.status, result.quality) == ("not_enough_data", None)
    assert result.reasons == ["The state's record has too few visits to score: 2."]


def test_an_unknown_count_is_never_scored_as_zero():
    result = score_rcfe(RcfeInputs(visits=9, type_a=0, type_b=0, upheld=0, fines=None))
    assert (result.status, result.quality) == ("not_enough_data", None)
    assert result.reasons == ["Part of the state's record is missing, so we can't score it."]


def test_nursing_homes_are_not_scored():
    result = score_snf()
    assert (result.status, result.quality) == ("not_scored", None)
    assert result.reasons == ["We don't score nursing homes yet."]
