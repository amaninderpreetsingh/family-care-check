"""Command line: `python -m fcc_etl list` and `python -m fcc_etl run <job> [args...]`."""

import argparse
import json
import sys
from datetime import UTC, datetime

from fcc_etl import workdb
from fcc_etl.jobs import JobContext, JobResult, job_names, load_job


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m fcc_etl")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("list", help="show every job")
    run = commands.add_parser("run", help="run one job")
    run.add_argument("job")
    run.add_argument("args", nargs=argparse.REMAINDER, help="passed to the job")
    options = parser.parse_args(argv)

    names = job_names()
    if options.command == "list":
        print("\n".join(names))
        return 0
    if options.job not in names:
        print(f"Unknown job: {options.job}. Jobs: {', '.join(names) or 'none yet'}", file=sys.stderr)
        return 2

    started = _now()
    try:
        result = load_job(options.job).run(JobContext(job=options.job, args=options.args))
    except Exception as error:
        _heartbeat(options.job, options.args, started, JobResult(ok=False, message=repr(error)))
        raise
    _heartbeat(options.job, options.args, started, result)
    if result.message:
        print(result.message)
    return 0 if result.ok else 1


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _heartbeat(job: str, args: list[str], started: str, result: JobResult) -> None:
    """Records the run for the freshness job. If that fails, the job's own result still stands."""
    try:
        db = workdb.connect()
        try:
            with db:
                db.execute(
                    "INSERT INTO job_runs (job, started_at, finished_at, status, message, stats)"
                    " VALUES (?, ?, ?, ?, ?, ?)",
                    (
                        job,
                        started,
                        _now(),
                        "ok" if result.ok else "failed",
                        result.message,
                        json.dumps({"args": args}),
                    ),
                )
        finally:
            db.close()
    except Exception as error:
        print(f"Heartbeat not recorded: {error!r}", file=sys.stderr)


if __name__ == "__main__":
    sys.exit(main())
