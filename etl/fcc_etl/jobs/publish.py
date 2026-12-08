"""Publishes new and changed `page_outputs` to the PAGES database, then drops them from the cache.

    FCC_ENV=production python -m fcc_etl run publish
    python -m fcc_etl run publish --local [DIR]     # DIR: wrangler's --persist-to

Each output's `key` is the key of its row in PAGES (see KINDS): a facility's slug, or
"ca/foster-city" for a city. An output that fails a check is skipped and reported, and the live
page stays as it was. Nothing is ever deleted. Safe to run again after a failure: a row counts
as published only once it is stored and purged.

At most DAILY_ITEMS go out per UTC day, however many runs there are. The rest wait for the next day.

Triggers keep facility_names_fts in step, so it is never written here.
"""

import argparse
import gzip
import json
import sqlite3
import sys
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import cached_property

import requests
from jsonschema import Draft7Validator

from fcc_etl import cfcache, config, d1, workdb
from fcc_etl.jobs import JobContext, JobResult

MAX_DB_BYTES = 400_000_000
"""Of the 500 MB a Free plan database can hold."""
BATCH = 500
DAILY_ITEMS = 25_000
"""The Free plan allows 100,000 written rows per UTC day, shared with APP. An item takes about 2.4, and a new
facility page 3 to 5. Counted here, because Cloudflare's own count is many minutes late."""
DEFAULT_SITE = "https://familycarecheck.com"

_SLUG = {"$ref": "#/definitions/Slug"}
DEFINITIONS = json.loads((d1.ROOT / "contracts" / "pages.schema.json").read_text())["definitions"] | {
    "Alias": {
        "type": "object",
        "additionalProperties": False,
        "required": ["alias", "slug"],
        "properties": {"alias": _SLUG, "slug": _SLUG},
    }
}


@dataclass(frozen=True)
class Kind:
    definition: str
    table: str
    key: str
    columns: Callable[[dict], dict]
    paths: Callable[[dict], list[str]]
    """Cached pages that show this row. Searches and sitemaps are left to expire."""
    blob: str | None = None
    """The column that holds the whole model, gzipped."""
    hash_col: str = "hash"

    @cached_property
    def _validator(self) -> Draft7Validator:
        return Draft7Validator({"$ref": f"#/definitions/{self.definition}", "definitions": DEFINITIONS})

    def row(self, key: str, text: str, hash: str) -> tuple[dict, list[str]]:
        """The row for PAGES and the paths to purge. Raises ValueError if the output isn't fit to publish."""
        model = json.loads(text, parse_constant=_refuse_constant)
        for error in self._validator.iter_errors(model):
            where = "/".join(map(str, error.absolute_path)) or "top level"
            raise ValueError(f"{where}: {error.message[:200]}")
        _check_sources(model)
        row = self.columns(model)
        if row[self.key] != key:
            raise ValueError(f"its key should be {row[self.key]}")
        if self.hash_col == "hash":
            row["hash"] = hash
        if self.blob:
            row[self.blob] = gzip.compress(_dump(model).encode(), mtime=0)
            if 2 * len(row[self.blob]) > d1.MAX_VALUE_BYTES:  # sent as hex
                raise ValueError("too big for D1, even gzipped")
        return row, self.paths(model)


def _pick(*names: str) -> Callable[[dict], dict]:
    return lambda model: {name: model[name] for name in names}


def _facility(page: dict) -> dict:
    same = _pick(
        "slug", "facility_id", "kind", "scope", "state", "status", "robots", "name", "data_changed_at"
    )
    return same(page) | {"city": page["address"]["city"], "card": _dump(page["card"])}


def _city(city: dict) -> dict:
    same = _pick("state", "slug", "name", "county", "facility_count", "robots", "data_changed_at")
    return {"key": f"{city['state']}/{city['slug']}"} | same(city)


# In publishing order, because a run can stop after any batch: pages go before the lists that link to them,
# and search chunks before the cities and places that load them. Chunks also name their neighbors, but all
# of them (about 110) fit in one batch.
KINDS = {
    "facility": Kind(
        "FacilityPage", "facility_pages", "slug", _facility, lambda m: [f"/facility/{m['slug']}"], "model"
    ),
    "alias": Kind("Alias", "facility_aliases", "alias", dict, lambda m: [f"/facility/{m['alias']}"]),
    "search_chunk": Kind(
        "SearchChunk",
        "search_chunks",
        "key",
        _pick("key"),
        lambda m: [f"/data/index/{m['key']}.json"],
        "json",
    ),
    "city": Kind(
        "CityPage",
        "city_pages",
        "key",
        _city,
        lambda m: [f"/places/{m['state']}/{m['slug']}", f"/places/{m['state']}"],
        "model",
    ),
    "place": Kind("PlaceLookup", "places_lookup", "key", dict, lambda m: []),
    "freshness": Kind(
        "SourceFreshness",
        "source_freshness",
        "source",
        dict,
        lambda m: ["/data-we-use"],
        hash_col="last_checked_at",
    ),
}


def _dump(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _refuse_constant(name: str) -> None:
    raise ValueError(f"{name} is not valid JSON")


def _check_sources(model: dict) -> None:
    """Every cited source is in sources[]. For those, the schema asks for a coverage window itself."""
    if "sources" not in model:
        return
    if missing := set(_cited(model)) - {source["id"] for source in model["sources"]}:
        raise ValueError(f"cites sources missing from sources[]: {', '.join(sorted(missing))}")


def _cited(value: object) -> Iterator[str]:
    if isinstance(value, dict):
        if "source_id" in value:
            yield value["source_id"]
        yield from value.get("source_ids", ())
        value = value.values()
    elif not isinstance(value, list):
        return
    for child in value:
        yield from _cited(child)


@dataclass(frozen=True)
class Item:
    key: str
    hash: str
    row: dict
    paths: list[str]


def publish(
    work: sqlite3.Connection,
    db: d1.D1,
    *,
    db_bytes: int,
    purge: Callable[[list[str]], object],
    track: bool = True,
) -> JobResult:
    """`db_bytes` is the size of PAGES now. `purge` takes site paths.

    published_hash is about the live site. Without `track` it is neither read nor written.
    """
    ready: dict[str, list[Item]] = {name: [] for name in KINDS}
    problems = []
    where = "WHERE published_hash IS NOT hash" if track else ""
    outputs = work.execute(f"SELECT kind, key, json, hash FROM page_outputs {where} ORDER BY kind, key")
    for name, key, text, hash in outputs:
        try:
            if name not in KINDS:
                raise ValueError("unknown kind")
            row, paths = KINDS[name].row(key, text, hash)
            _row_bytes(row)  # text that isn't valid UTF-8 fails here, not halfway through a batch
            ready[name].append(Item(key, hash, row, paths))
        except ValueError as error:
            problems.append(f"Skipped {name} {key}: {error}")

    total = sum(map(len, ready.values()))
    waiting = total + len(problems)
    done, full = 0, False
    try:
        projected = db_bytes + sum(_growth(db, KINDS[name], items) for name, items in ready.items())
        if total and projected > MAX_DB_BYTES:
            problems.append(f"Stopped: PAGES would be {projected / 1e6:.0f} MB, over the 400 MB limit.")
        else:
            batches = (
                (name, items[start : start + BATCH])
                for name, items in ready.items()
                for start in range(0, len(items), BATCH)
            )
            for name, batch in batches:
                if track:
                    if full := not _count(work, len(batch)):
                        break  # nothing smaller may go instead: it could link to what waits
                    # Until the batch is through, PAGES may hold either version. Cleared first, so
                    # these rows stay pending even if a builder goes back to the old version.
                    _mark(work, name, {item.key: None for item in batch})
                _publish_batch(db, purge, KINDS[name], batch)
                if track:
                    # The hash we sent: a builder may have changed the output since.
                    _mark(work, name, {item.key: item.hash for item in batch})
                done += len(batch)
    except (d1.D1Error, requests.RequestException) as error:
        problems.append(f"Stopped, run again to finish: {error}")
    message = f"Published {done} of {waiting}."
    if full:
        message += f" Held back {total - done} for the next UTC day: the cap is {DAILY_ITEMS:,} items a day."
    return JobResult(ok=not problems, message="\n".join([message, *problems]))


def _utc_day() -> str:
    return datetime.now(UTC).date().isoformat()


def _count(work: sqlite3.Connection, items: int) -> bool:
    """Counts a batch toward today's cap, or returns False if it doesn't fit. Before it is sent, because one
    that fails may have been written."""
    with work:
        work.execute("INSERT OR IGNORE INTO publish_days VALUES (?, 0)", (day := _utc_day(),))
        return bool(
            work.execute(
                "UPDATE publish_days SET items = items + ? WHERE day = ? AND items + ? <= ?",
                (items, day, items, DAILY_ITEMS),
            ).rowcount
        )


def _mark(work: sqlite3.Connection, name: str, hashes: dict[str, str | None]) -> None:
    with work:
        work.executemany(
            "UPDATE page_outputs SET published_hash = ? WHERE kind = ? AND key = ?",
            [(hash, name, key) for key, hash in hashes.items()],
        )


def _publish_batch(
    db: d1.D1, purge: Callable[[list[str]], object], kind: Kind, batch: list[Item]
) -> None:
    db.upsert_changed(kind.table, [item.row for item in batch], kind.key, kind.hash_col)
    # Even when nothing was sent: an earlier run may have stored these rows and failed right after.
    version = db.select("SELECT value FROM meta WHERE key = 'data_version'")
    meta = {
        "data_version": str(int(version[0]["value"]) + 1 if version else 1),
        "generated_at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    db.upsert_changed("meta", [{"key": k, "value": v} for k, v in meta.items()], "key", "value")
    if paths := list(dict.fromkeys(path for item in batch for path in item.paths)):
        purge(paths)


def _growth(db: d1.D1, kind: Kind, items: list[Item]) -> int:
    """About how many bytes these rows add, less the models they replace. Rounds up."""
    growth = sum(_row_bytes(item.row) for item in items)
    if kind.blob:
        for start in range(0, len(items), d1.MAX_PARAMS):
            keys = [item.key for item in items[start : start + d1.MAX_PARAMS]]
            stored = db.select(
                f"SELECT coalesce(sum((length({kind.blob}) + 4095) / 4096 * 4096), 0) AS bytes"
                f" FROM {kind.table} WHERE {kind.key} IN ({', '.join('?' * len(keys))})",
                keys,
            )
            growth -= stored[0]["bytes"]
    return growth


def _row_bytes(row: dict) -> int:
    """Space in the database: a model fills whole 4 KB pages, and 200 bytes cover the indexes."""
    return 200 + sum(
        -(-len(value) // 4096) * 4096 if isinstance(value, bytes) else len(str(value).encode())
        for value in row.values()
    )


def live(session: requests.Session | None = None) -> tuple[d1.D1, int, Callable[[list[str]], object]]:
    """PAGES on Cloudflare, its size in bytes, and its purge. `session` is for test fakes."""
    account, database = config.require("CLOUDFLARE_ACCOUNT_ID"), config.require("FCC_D1_PAGES_ID")
    token, zone = config.require("CF_ETL_TOKEN"), config.get("CF_ZONE_ID")
    site = config.get("FCC_SITE_URL", DEFAULT_SITE)
    # Refuses to go on unless this is a production run.
    db = d1.D1("PAGES", database_id=database, account_id=account, token=token, session=session)
    http = session or requests.Session()

    query = f"https://api.cloudflare.com/client/v4/accounts/{account}/d1/database/{database}/query"
    size = d1.post(http, query, token, {"sql": "SELECT 1"})["result"][0]["meta"]["size_after"]

    if not zone:
        # The workers.dev preview: no zone yet, and the Cache API stores nothing there.
        print("CF_ZONE_ID is not set, so no pages are dropped from the cache.", file=sys.stderr)
        return db, size, lambda paths: None

    def purge(paths: list[str]) -> None:
        # The Worker's cache key holds the deployed version: cacheKey() in src/lib/http/cache.ts.
        # Asked each time, because a deploy can land during a long run.
        health = http.get(f"{site}/api/health", headers={"User-Agent": config.USER_AGENT}, timeout=30)
        health.raise_for_status()
        version = health.json()["version"]
        urls = [f"{site}{path}?fcc-version={version}" for path in paths]
        cfcache.purge(urls, zone_id=zone, token=token, session=session)

    return db, size, purge


def run(ctx: JobContext) -> JobResult:
    parser = argparse.ArgumentParser(prog="publish")
    parser.add_argument("--local", nargs="?", const=d1.ROOT / ".wrangler" / "state", metavar="DIR")
    options = parser.parse_args(ctx.args)
    if options.local:
        db, size, purge = d1.D1.local("fcc-pages-local", options.local), 0, lambda paths: None
    else:
        db, size, purge = live()
    work = workdb.connect()
    try:
        return publish(work, db, db_bytes=size, purge=purge, track=not options.local)
    finally:
        work.close()
