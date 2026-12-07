"""Weekly copy of moderation_log in RAW, at `modlog/{date}.jsonl`, that shows if a row was changed.

Each line is {"row", "prev", "hash"}. `hash` is the SHA-256 of `prev` and the row, and `prev` is the
hash of the line before, across all files. Before adding new rows, every export checks the whole
chain and compares it with the database. On a difference it adds nothing and fails every night.

To start a new chain, for example after a D1 Time Travel restore, move the old files out of `modlog/`.
"""

import hashlib
import json
from collections.abc import Iterable
from datetime import date

from fcc_etl import snapshot
from fcc_etl.d1 import D1

PREFIX = "modlog/"
EVERY_DAYS = 7
PAGE = 1000
START = "0" * 64
COLUMNS = "id, at, actor, object_type, object_id, facility_id, action, reason, details_json"


class ModlogChanged(Exception):
    """A row was edited, added or removed after it was exported."""


def export(db: D1, r2, today: date) -> str:
    bucket = snapshot.raw_bucket()
    pages = r2.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=PREFIX)
    keys = sorted(item["Key"] for page in pages for item in page.get("Contents", []))
    if keys:
        last = date.fromisoformat(keys[-1].removeprefix(PREFIX).removesuffix(".jsonl"))
        if (today - last).days < EVERY_DAYS:
            return "Moderation log: not due."

    files = [r2.get_object(Bucket=bucket, Key=key)["Body"].read().decode() for key in keys]
    exported, head = verify(line for file in files for line in file.split("\n") if line)
    rows = _rows(db)
    old = [row for row in rows if exported and row["id"] <= exported[-1]["id"]]
    _compare(exported, old)

    new = rows[len(old) :]
    if not new:
        return f"Moderation log: no new rows. Chain head {head}."
    lines = []
    for row in new:
        line = {"row": row, "prev": head, "hash": _hash(head, row)}
        lines.append(json.dumps(line) + "\n")
        head = line["hash"]
    # IfNoneMatch: an export is never overwritten.
    key = f"{PREFIX}{today.isoformat()}.jsonl"
    r2.put_object(Bucket=bucket, Key=key, Body="".join(lines).encode(), IfNoneMatch="*")
    # The head goes to the job's output, a copy outside Cloudflare.
    return f"Moderation log: exported {len(new)} rows. Chain head {head}."


def verify(lines: Iterable[str]) -> tuple[list[dict], str]:
    """The rows and the last hash. Raises ModlogChanged at the first line that breaks the chain."""
    rows, head = [], START
    for text in lines:
        line = json.loads(text)
        if line["prev"] != head or line["hash"] != _hash(head, line["row"]):
            raise ModlogChanged(f"moderation_log row {line['row'].get('id')} breaks the chain in the export")
        rows.append(line["row"])
        head = line["hash"]
    return rows, head


def _hash(prev: str, row: dict) -> str:
    text = json.dumps(row, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(f"{prev}\n{text}".encode()).hexdigest()


def _compare(exported: list[dict], stored: list[dict]) -> None:
    before, now = ({row["id"]: row for row in rows} for rows in (exported, stored))
    for id in sorted(before.keys() | now.keys()):
        if before.get(id) != now.get(id):
            raise ModlogChanged(f"moderation_log row {id} in the database differs from its export")


def _rows(db: D1) -> list[dict]:
    """The whole log, oldest first."""
    rows: list[dict] = []
    where = ""
    while True:
        page = db.select(f"SELECT {COLUMNS} FROM moderation_log {where} ORDER BY id LIMIT {PAGE}")
        rows += page
        if len(page) < PAGE:
            return rows
        where = f"WHERE id > {int(page[-1]['id'])}"
