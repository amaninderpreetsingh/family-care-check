"""Jobs. Each module here is one job, found by file name, with `run(ctx) -> JobResult`.

Modules whose name starts with "_" are helpers, not jobs.
"""

import importlib
import pkgutil
from dataclasses import dataclass, field
from types import ModuleType


@dataclass(frozen=True)
class JobContext:
    """What the CLI hands to a job."""

    job: str
    args: list[str] = field(default_factory=list)
    """Anything after the job name on the command line."""


@dataclass(frozen=True)
class JobResult:
    ok: bool = True
    message: str = ""


def job_names() -> list[str]:
    return sorted(m.name for m in pkgutil.iter_modules(__path__) if not m.name.startswith("_"))


def load_job(name: str) -> ModuleType:
    return importlib.import_module(f"{__name__}.{name}")
