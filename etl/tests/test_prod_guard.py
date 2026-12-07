import os
import subprocess
import sys
from pathlib import Path

import pytest

from conftest import find_prod

ETL = Path(__file__).parent.parent


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("ENVIRONMENT", "production"),
        ("BASE_URL", "https://PROD.example.com"),
        ("PROD_TOKEN", "x"),
        ("FCC_WORKDB_PATH", "/x/fcc-production.sqlite"),
    ],
)
def test_production_env_is_found_without_its_value(tmp_path, name, value):
    assert find_prod({name: value}, tmp_path) == [f"environment variable {name}"]


def test_local_values_and_machine_paths_pass(tmp_path):
    env = {"FCC_D1_NAME": "fcc-app-local", "PWD": "/code/product-site", "GITHUB_HEAD_REF": "product-card"}
    assert find_prod(env, tmp_path) == []


@pytest.mark.parametrize("file", ["wrangler.toml", "etl/.env"])
def test_production_in_config_file_is_found(tmp_path, file):
    (tmp_path / "etl").mkdir()
    (tmp_path / file).write_text("# not production\nBUCKET=fcc-raw-production\n")
    assert find_prod({}, tmp_path) == [f"{file}:2"]


def test_pytest_stops_before_any_test():
    result = subprocess.run(
        [sys.executable, "-m", "pytest", "tests/test_smoke.py"],
        cwd=ETL,
        env={**os.environ, "FCC_D1_NAME": "fcc-app-production"},
        capture_output=True,
        text=True,
    )
    output = result.stdout + result.stderr
    assert result.returncode == pytest.ExitCode.USAGE_ERROR
    assert "PROD GUARD" in output
    assert "passed" not in output


def test_real_secrets_file_is_never_used():
    assert os.environ["FCC_SECRETS_FILE"] == os.devnull
