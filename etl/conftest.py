"""Stops pytest before any test runs if it could touch production.

The Python twin of tests/setup/prod-guard.ts: keep the two ignore lists the same.
"""

import os
import re
from collections.abc import Mapping
from pathlib import Path

import pytest

PROD = re.compile("prod", re.IGNORECASE)  # also matches "production"

# Variables that describe the machine, shell or CI runner, not something a test
# could connect to. Everything else is checked.
IGNORED_ENV = re.compile(
    r"_|(MAN|INFO|NODE_|PYTHON|GO|F|CD)?PATH|PWD|OLDPWD|INIT_CWD|HOME|SHELL|TMPDIR|LS_COLORS|__.*"
    r"|(npm|GITHUB|RUNNER|ACTIONS|CLAUDE|CMUX|ORCH|TERM|GHOSTTY|VSCODE|XPC|SSH|HOMEBREW)_.*"
    r"|CLAUDECODE|VIRTUAL_ENV.*"
)

# From the repo root: wrangler, which some ETL tests run, reads these too.
CONFIG_FILES = ("wrangler.*", ".dev.vars*", ".env*", "etl/.env*")


def find_prod(env: Mapping[str, str], root: Path) -> list[str]:
    """Where a production-looking name or value was found. Never includes the value."""
    found = [
        f"environment variable {name}"
        for name, value in env.items()
        if value and not IGNORED_ENV.fullmatch(name) and (PROD.search(name) or PROD.search(value))
    ]
    for file in sorted(f for pattern in CONFIG_FILES for f in root.glob(pattern) if f.is_file()):
        for number, line in enumerate(file.read_text().splitlines(), 1):
            if not line.lstrip().startswith(("#", "//")) and PROD.search(line):
                found.append(f"{file.relative_to(root)}:{number}")
    return found


def pytest_configure() -> None:
    found = find_prod(os.environ, Path(__file__).parent.parent)
    if found:
        raise pytest.UsageError(
            f"PROD GUARD: refusing to run tests. These look like production: {', '.join(found)}"
        )
    # Tests never read the owner's real keys.
    os.environ["FCC_SECRETS_FILE"] = os.devnull
