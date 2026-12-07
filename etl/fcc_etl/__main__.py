"""Command line: `python -m fcc_etl list` and `python -m fcc_etl run <job> [args...]`."""

import argparse
import sys

from fcc_etl.jobs import JobContext, job_names, load_job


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

    result = load_job(options.job).run(JobContext(job=options.job, args=options.args))
    if result.message:
        print(result.message)
    return 0 if result.ok else 1


if __name__ == "__main__":
    sys.exit(main())
