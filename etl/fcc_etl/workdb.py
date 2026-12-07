"""The Mac's SQLite work database: history, crosswalk, documents and built pages.

`connect()` first applies every `schema/*.sql` file it has not applied yet, in name order.
An applied file is frozen: to change a table, add a new file.
"""

import hashlib
import os
import sqlite3
from pathlib import Path

SCHEMA_DIR = Path(__file__).parent / "schema"
DEFAULT_PATH = Path(__file__).parents[2] / "data" / "work" / "fcc.sqlite"


def connect(path: Path | str | None = None, schema_dir: Path = SCHEMA_DIR) -> sqlite3.Connection:
    """Open the work database (default: `FCC_WORKDB_PATH`, then `data/work/fcc.sqlite`)."""
    path = Path(path or os.environ.get("FCC_WORKDB_PATH") or DEFAULT_PATH)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, timeout=60)  # launchd jobs can overlap
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("PRAGMA foreign_keys = ON")
        _migrate(conn, schema_dir)
    except BaseException:
        conn.close()
        raise
    return conn


def _migrate(conn: sqlite3.Connection, schema_dir: Path) -> None:
    conn.execute("CREATE TABLE IF NOT EXISTS schema_files (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL)")
    for file in sorted(schema_dir.glob("*.sql")):
        sql = file.read_text()
        sha256 = hashlib.sha256(sql.encode()).hexdigest()
        if _applied(conn, file.name, sha256):
            continue
        try:
            # The insert comes first, so a second process waiting on the lock stops there.
            record = f"INSERT INTO schema_files VALUES ('{file.name}', '{sha256}');"
            conn.executescript(f"BEGIN IMMEDIATE;\n{record}\n{sql}\n;COMMIT;")
        except sqlite3.Error:
            conn.rollback()
            if not _applied(conn, file.name, sha256):
                raise


def _applied(conn: sqlite3.Connection, name: str, sha256: str) -> bool:
    row = conn.execute("SELECT sha256 FROM schema_files WHERE name = ?", (name,)).fetchone()
    if row and row["sha256"] != sha256:
        raise RuntimeError(f"{name} changed after it was applied. Put the change in a new schema file.")
    return row is not None
