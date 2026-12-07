"""Settings, looked up in this order: the environment, `etl/.env`, then the owner's key file.

The key file lives outside the repo (`FCC_SECRETS_FILE`). Never print a value from here.
"""

import os
import re
from pathlib import Path

ETL = Path(__file__).parent.parent
WORK_DIR = ETL.parent / "data" / "work"
"""Local state, gitignored."""

USER_AGENT = "FamilyCareCheck-DataBot/1.0 (+https://familycarecheck.com/about/data)"

# The same format push-secrets.sh reads: KEY=VALUE, no quotes, "# comments" ignored.
_LINE = re.compile(r"\s*([A-Z0-9_]+)\s*=\s*([^\s#]*)")


def _read(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    return dict(m.groups() for m in map(_LINE.match, path.read_text().splitlines()) if m)


def get(name: str, default: str = "") -> str:
    local = _read(ETL / ".env")
    if value := os.environ.get(name) or local.get(name):
        return value
    secrets = (
        os.environ.get("FCC_SECRETS_FILE")
        or local.get("FCC_SECRETS_FILE")
        or "~/.config/family-care-check/secrets.env"
    )
    return _read(Path(secrets).expanduser()).get(name) or default


def require(name: str) -> str:
    if value := get(name):
        return value
    raise RuntimeError(f"Missing setting {name}. Add it to the file FCC_SECRETS_FILE points to.")
