"""Checks new summaries in code. Run it after summarize and before the page builders.

    python -m fcc_etl run verify_summaries

Only items that pass every check can be published. See fcc_etl/verify.py.
"""

from fcc_etl import verify, workdb
from fcc_etl.jobs import JobContext, JobResult


def run(ctx: JobContext) -> JobResult:
    db = workdb.connect()
    try:
        counts = verify.verify_pending(db)
    finally:
        db.close()
    by_check = ", ".join(f"{name} {counts[name]}" for name in verify.CHECKS if counts[name])
    failed = f"{counts['failed']} failed" + (f" ({by_check})" if by_check else "")
    return JobResult(message=f"Summary items: {counts['passed']} passed, {failed}.")
