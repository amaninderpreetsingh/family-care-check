import os
import plistlib
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from fcc_etl.jobs import job_names

LAUNCHD = Path(__file__).parents[1] / "launchd"
PREFIX = "com.familycarecheck."
MAC_ONLY = pytest.mark.skipif(sys.platform != "darwin", reason="needs macOS")

SUN, MON, THU = 0, 1, 4
DAILY = {
    "maintenance": (2, 13),
    "review_summary": (3, 11),
    "bill_extract": (3, 41),
    "cdss_rcfe": (5, 17),
    "cdss_reports": (6, 7),
    "cms_current": (6, 23),
    "hcai": (6, 37),
    "dhcs_alw": (6, 43),
    "crosswalk": (6, 51),
    "upload_status": (7, 1),
    "summarize": (7, 5),
    "geocode": (7, 13),
    "google_ids": (7, 29),
    "verify_summaries": (8, 17),
    "build_snf": (8, 23),
    "build_rcfe": (8, 37),
    "build_index": (8, 53),
    "publish": (9, 10),
    "spot_check": (9, 43),
    "freshness": (10, 30),
}
SCHEDULE = {job: [{"Hour": hour, "Minute": minute}] for job, (hour, minute) in DAILY.items()} | {
    "cdph_sea": [{"Weekday": day, "Hour": 4, "Minute": 41} for day in (MON, THU)],
    "chf_pdfs": [{"Weekday": day, "Hour": 6, "Minute": 57} for day in (MON, THU)],
    "pbj": [{"Weekday": SUN, "Hour": 3, "Minute": 53}],
    "zcta": [{"Month": 10, "Day": 5, "Hour": 4, "Minute": 7}],
    "places": [{"Month": 10, "Day": 5, "Hour": 4, "Minute": 19}],
    "review_checks": [{"Minute": minute} for minute in (4, 19, 34, 49)],
}
BY_HAND = {"cms_archive"}

# The only jobs that may touch the live databases.
LIVE = {
    "bill_extract",
    "freshness",
    "maintenance",
    "publish",
    "review_checks",
    "review_summary",
    "spot_check",
    "upload_status",
}


def plists() -> dict[str, dict]:
    return {
        path.stem.removeprefix(PREFIX): plistlib.loads(path.read_bytes()) for path in LAUNCHD.glob("*.plist")
    }


def test_every_job_is_scheduled_at_its_time_and_off_the_hour():
    found = plists()
    assert {job: plist["StartCalendarInterval"] for job, plist in found.items()} == SCHEDULE
    assert set(found) | BY_HAND == set(job_names())
    assert all(time["Minute"] != 0 for times in SCHEDULE.values() for time in times)


def test_each_plist_runs_its_own_job_and_only_live_ones_get_production():
    for job, plist in plists().items():
        command = ["__REPO__/etl/.venv/bin/python", "-m", "fcc_etl", "run", job]
        extra = ["--limit", "500"] if job == "summarize" else []
        assert plist == {
            "Label": PREFIX + job,
            "ProgramArguments": command + extra,
            "WorkingDirectory": "__REPO__/etl",
            "StartCalendarInterval": SCHEDULE[job],
            "StandardOutPath": f"__LOGS__/{job}.log",
            "StandardErrorPath": f"__LOGS__/{job}.log",
        } | ({"EnvironmentVariables": {"FCC_ENV": "production"}} if job in LIVE else {})


# Keeps the loaded labels in a file, and a log of the changes. Like launchd, it won't load a label twice.
LAUNCHCTL = f"""#!{sys.executable} -IS
import os, sys
from pathlib import Path

state, log = Path(os.environ["FAKE_STATE"]), Path(os.environ["FAKE_LOG"])
loaded = set(state.read_text().split())
command, label = sys.argv[1], Path(sys.argv[-1]).name.removesuffix(".plist")
if (label in loaded) == (command == "bootstrap"):
    sys.exit(5)
if command != "print":
    state.write_text(" ".join(loaded ^ {{label}}))
    with log.open("a") as file:
        print(command, label, file=file)
"""


@pytest.fixture
def install(tmp_path):
    """Runs a copy of install.sh in a pretend home, with a fake launchctl. Returns what launchd was told."""
    launchd = tmp_path / "repo" / "etl" / "launchd"
    shutil.copytree(LAUNCHD, launchd)
    python = launchd.parent / ".venv" / "bin" / "python"
    launchctl = tmp_path / "bin" / "launchctl"
    for script, text in (
        (python, "#!/bin/bash\nprintf '%s\\n' " + " ".join(job_names()) + "\n"),
        (launchctl, LAUNCHCTL),
    ):
        script.parent.mkdir(parents=True)
        script.write_text(text)
        script.chmod(0o755)
    state, log = tmp_path / "state", tmp_path / "log"
    state.write_text("")
    env = {
        "HOME": str(tmp_path),
        "PATH": f"{launchctl.parent}:{os.defpath}",
        "FAKE_STATE": str(state),
        "FAKE_LOG": str(log),
    }

    def run(*args: str) -> list[str]:
        log.write_text("")
        subprocess.run([launchd / "install.sh", *args], env=env, check=True, timeout=120)
        return log.read_text().splitlines()

    return run


@MAC_ONLY
def test_install_is_idempotent_and_touches_only_what_changed(install, tmp_path):
    agents, templates = tmp_path / "Library/LaunchAgents", tmp_path / "repo/etl/launchd"
    other = agents / "com.someone.else.plist"
    agents.mkdir(parents=True)
    other.write_text("not ours")

    assert install("cdss_rcfe") == [f"bootstrap {PREFIX}cdss_rcfe"]
    assert len(install()) == len(SCHEDULE) - 1
    assert install() == []

    logs = tmp_path / "Library/Logs/familycarecheck"
    installed = plistlib.loads((agents / f"{PREFIX}publish.plist").read_bytes())
    assert logs.is_dir() and installed["StandardOutPath"] == str(logs / "publish.log")
    assert installed["WorkingDirectory"] == str((tmp_path / "repo/etl").resolve())

    changed = templates / f"{PREFIX}pbj.plist"
    changed.write_text(changed.read_text().replace("<integer>53<", "<integer>54<"))
    (templates / f"{PREFIX}zcta.plist").unlink()
    assert install() == [f"bootout {PREFIX}pbj", f"bootstrap {PREFIX}pbj", f"bootout {PREFIX}zcta"]

    assert len(install("--uninstall")) == len(SCHEDULE) - 1
    assert list(agents.iterdir()) == [other]


@MAC_ONLY
def test_plutil_accepts_every_plist():
    subprocess.run(["plutil", "-lint", "-s", *LAUNCHD.glob("*.plist")], check=True)
