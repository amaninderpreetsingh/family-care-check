"""Cloudflare D1 client: the HTTP API for the live site, `wrangler d1 execute --local` for tests.

Production needs FCC_ENV=production and is always refused under pytest.
"""

import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterator, Mapping, Sequence
from pathlib import Path
from typing import Self

import requests

ROOT = Path(__file__).parents[2]
WRANGLER = ROOT / "node_modules" / ".bin" / "wrangler"

# D1 limits: https://developers.cloudflare.com/d1/platform/limits/
MAX_STATEMENT_BYTES = 99_000  # of 100,000
MAX_PARAMS = 100
MAX_VALUE_BYTES = 2_000_000

type Value = str | int | float | bytes | None
type Row = Mapping[str, Value]

_PROD = re.compile("prod", re.IGNORECASE)  # also matches "production"
_DELETES = re.compile(r"\b(DELETE|DROP|TRUNCATE)\b|\bREPLACE\s+INTO\b|\bOR\s+REPLACE\b", re.IGNORECASE)
_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
# Quoted text and comments are matched first, so a "?" inside them is left alone.
_PLACEHOLDER = re.compile(r"""'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|/\*.*?\*/|\?""", re.DOTALL)


class D1Error(RuntimeError):
    pass


class ProdGuardError(D1Error):
    pass


def in_pytest() -> bool:
    return "pytest" in sys.modules or "PYTEST_CURRENT_TEST" in os.environ


def guard_production(*names: str, session: object) -> None:
    """Refuse production unless this is a production run.

    Live ids are UUIDs that name nothing and there is no staging site, so every real
    connection to Cloudflare counts as production, whatever the target is called.
    """
    real_connection = session is None or isinstance(session, requests.Session)
    if not real_connection and not any(_PROD.search(name) for name in names):
        return
    if in_pytest() or os.environ.get("FCC_ENV") != "production":
        raise ProdGuardError("PROD GUARD: production needs FCC_ENV=production and is refused under pytest.")


class D1:
    """One database. `session` is for test fakes; leave it out to talk to Cloudflare."""

    def __init__(
        self,
        name: str,
        *,
        database_id: str,
        account_id: str,
        token: str,
        session: requests.Session | None = None,
    ) -> None:
        guard_production(name, database_id, session=session)
        self.name = name
        self._persist_to: Path | None = None
        self._url = f"https://api.cloudflare.com/client/v4/accounts/{account_id}/d1/database/{database_id}/query"
        self._token = token
        self._session = session or requests.Session()

    @classmethod
    def local(cls, name: str, persist_to: Path | str = ROOT / ".wrangler" / "state") -> Self:
        """A local database from wrangler.toml. Values go into the SQL text, so a row must be under 100 KB."""
        guard_production(name, session="wrangler --local")
        self = cls.__new__(cls)
        self.name = name
        self._persist_to = Path(persist_to)
        return self

    def select(self, sql: str, params: Sequence[Value] = ()) -> list[dict]:
        if not re.match(r"\s*(SELECT|WITH)\b", sql, re.IGNORECASE):
            raise D1Error("select() only runs SELECT. Use execute() to write.")
        return self._run(sql, params, retry=True)

    def execute(self, sql: str, params: Sequence[Value] = ()) -> list[dict]:
        """Run one write. Not retried, because it may have gone through before an error."""
        return self._run(sql, params, retry=False)

    def upsert_changed(self, table: str, rows: Sequence[Row], key: str, hash_col: str = "hash") -> int:
        """Insert new rows and update those whose `hash_col` differs. Returns how many were sent.

        Reads the stored hashes first, so unchanged rows cost no writes. Rows missing from
        `rows` are left alone. Safe to run again after a failure. A table without a hash can
        compare any column, such as `value` in meta.
        """
        if not rows:
            return 0
        columns = list(rows[0])
        for name in (table, key, hash_col, *columns):
            if not _NAME.fullmatch(name):
                raise D1Error(f"Not a table or column name: {name!r}")
        if any(row.keys() != rows[0].keys() for row in rows):
            raise D1Error(f"{table}: every row needs the same columns")
        if len({row[key] for row in rows}) != len(rows):
            raise D1Error(f"{table}: two rows have the same {key}")

        stored = {}
        for chunk in _chunks([{key: row[key]} for row in rows], overhead=500):
            keys = [row[key] for row in chunk]
            marks = ", ".join("?" * len(keys))
            columns_sql = f'"{key}" AS k, "{hash_col}" AS h'
            found = self.select(f'SELECT {columns_sql} FROM "{table}" WHERE "{key}" IN ({marks})', keys)
            stored.update((row["k"], row["h"]) for row in found)
        changed = [row for row in rows if row[key] not in stored or stored[row[key]] != row[hash_col]]

        names = ", ".join(f'"{c}"' for c in columns)
        updates = ", ".join(f'"{c}" = excluded."{c}"' for c in columns if c != key)
        head = f'INSERT INTO "{table}" ({names}) VALUES '
        tail = f' ON CONFLICT ("{key}") DO ' + (f"UPDATE SET {updates}" if updates else "NOTHING")
        marks = f"({', '.join('?' * len(columns))})"
        for chunk in _chunks(changed, overhead=len(head) + len(tail)):
            sql = head + ", ".join([marks] * len(chunk)) + tail
            self._run(sql, [row[c] for row in chunk for c in columns], retry=True)
        return len(changed)

    def _run(self, sql: str, params: Sequence[Value], *, retry: bool) -> list[dict]:
        if "pages" in self.name.lower() and _DELETES.search(sql):
            raise D1Error("Published rows are never deleted or replaced. Use upsert_changed().")
        if self._persist_to:
            return self._run_local(_bind(sql, params, inline=True)[0])
        sql, bound = _bind(sql, params, inline=False)
        if len(sql.encode()) > MAX_STATEMENT_BYTES or len(bound) > MAX_PARAMS:
            raise D1Error(f"Over D1's limits: {len(sql.encode())} bytes of SQL, {len(bound)} params")
        body = post(self._session, self._url, self._token, {"sql": sql, "params": bound}, retry=retry)
        return body["result"][-1]["results"]

    def _run_local(self, sql: str) -> list[dict]:
        with tempfile.NamedTemporaryFile("w", suffix=".sql", encoding="utf-8") as file:
            file.write(sql)
            file.flush()
            command = [WRANGLER, "d1", "execute", self.name, "--local", "--json", "--yes"]
            done = subprocess.run(
                [*command, "--persist-to", self._persist_to.resolve(), "--file", file.name],
                cwd=ROOT,
                capture_output=True,
                text=True,
            )
        if done.returncode:
            raise D1Error(f"wrangler failed: {(done.stdout + done.stderr).strip()[:1000]}")
        return json.loads(done.stdout)[-1]["results"]


def post(session: requests.Session, url: str, token: str, body: dict, *, retry: bool = True) -> dict:
    """POST to the Cloudflare API, up to 4 times.

    The API allows 1,200 requests per 5 minutes, then answers 429 for 5 minutes. A 429 was
    not run, so it is always tried again. Other failures may have run: only with `retry`.
    """
    for wait in (1, 4, 15, None):
        again = retry
        try:
            response = session.post(url, json=body, headers={"Authorization": f"Bearer {token}"}, timeout=60)
        except (requests.ConnectionError, requests.Timeout) as error:
            problem = type(error).__name__
        else:
            try:
                answer = response.json()
            except ValueError:
                answer = {}
            if response.status_code == 200 and answer.get("success"):
                return answer
            problem = f"HTTP {response.status_code} {answer.get('errors') or ''}".strip()
            if response.status_code == 429:
                again = True
                after = response.headers.get("Retry-After", "")
                wait = wait and (min(int(after), 600) if after.isdecimal() else 300)
            elif response.status_code < 500:
                break
        if not again or wait is None:
            break
        time.sleep(wait)
    raise D1Error(f"Cloudflare API: {problem}")


def _chunks(rows: Sequence[Row], overhead: int) -> Iterator[list[Row]]:
    """Split rows so each statement, values included, stays under D1's limits.

    A row over 100 KB by itself gets its own statement: bound values may be up to 2 MB.
    """
    chunk: list[Row] = []
    size = count = 0
    for row in rows:
        row_size = sum(_size(value) for value in row.values())
        row_params = sum(isinstance(value, str | bytes) for value in row.values())  # see _bind
        if chunk and (overhead + size + row_size > MAX_STATEMENT_BYTES or count + row_params > MAX_PARAMS):
            yield chunk
            chunk, size, count = [], 0, 0
        chunk.append(row)
        size += row_size
        count += row_params
    if chunk:
        yield chunk


def _size(value: Value) -> int:
    """Bytes the value takes in a statement, counting its quotes, commas and unhex(?)."""
    if isinstance(value, bytes):
        return 2 * len(value) + 15
    if isinstance(value, str):
        return len(value.encode()) + value.count("'") + 15
    return 30


def _bind(sql: str, params: Sequence[Value], *, inline: bool) -> tuple[str, list[str]]:
    """Fill in each `?`. The HTTP API only takes string params, so numbers and NULL become SQL text
    and bytes are sent as hex. With `inline` everything becomes SQL text, for wrangler."""
    values = iter(params)
    bound: list[str] = []

    def fill(match: re.Match) -> str:
        if match[0] != "?":
            return match[0]
        try:
            value = next(values)
        except StopIteration:
            raise D1Error("Fewer params than ? marks") from None
        if value is None:
            return "NULL"
        if isinstance(value, int | float):
            if not math.isfinite(value):
                raise D1Error(f"Not a number D1 can store: {value}")
            return f"({+value!r})"  # + turns True into 1; brackets stop "-?" becoming a "--" comment
        if not isinstance(value, str | bytes):
            raise D1Error(f"Can't send a {type(value).__name__} to D1")
        text = value.hex() if isinstance(value, bytes) else value
        if len(text.encode()) > MAX_VALUE_BYTES:
            raise D1Error("A value is over D1's 2 MB limit")
        if inline:
            return f"X'{text}'" if isinstance(value, bytes) else "'" + text.replace("'", "''") + "'"
        bound.append(text)
        return "unhex(?)" if isinstance(value, bytes) else "?"

    sql = _PLACEHOLDER.sub(fill, sql)
    if next(values, bound) is not bound:
        raise D1Error("More params than ? marks")
    return sql, bound
