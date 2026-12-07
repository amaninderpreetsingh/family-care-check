import pytest

from fcc_etl import jobs
from fcc_etl.__main__ import main

JOB = """
from fcc_etl.jobs import JobResult

def run(ctx):
    return JobResult(ok="--fail" not in ctx.args, message=f"{ctx.job} {ctx.args}")
"""


@pytest.fixture
def demo_job(tmp_path, monkeypatch):
    (tmp_path / "demo_job.py").write_text(JOB)
    (tmp_path / "_helper.py").write_text("")
    monkeypatch.setattr(jobs, "__path__", [str(tmp_path)])
    monkeypatch.setenv("FCC_WORKDB_PATH", str(tmp_path / "work.sqlite"))


def test_cli_discovers_jobs_and_skips_helpers(demo_job, capsys):
    assert main(["list"]) == 0
    assert capsys.readouterr().out == "demo_job\n"


def test_cli_runs_a_job_with_its_arguments(demo_job, capsys):
    assert main(["run", "demo_job", "--limit", "5"]) == 0
    assert capsys.readouterr().out == "demo_job ['--limit', '5']\n"


def test_failed_job_exits_1(demo_job):
    assert main(["run", "demo_job", "--fail"]) == 1


def test_unknown_job_exits_2(capsys):
    assert main(["run", "no_such_job"]) == 2
    assert "Unknown job: no_such_job" in capsys.readouterr().err
