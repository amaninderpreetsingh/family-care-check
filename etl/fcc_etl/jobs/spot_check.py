"""Picks what the owner looks over in /admin/spot-check. Free: no model reads anything.

    FCC_ENV=production python -m fcc_etl run spot_check
    python -m fcc_etl run spot_check --local [DIR]     # DIR: wrangler's --persist-to

Daily, after publish. Takes about 2% of the AI summaries and reviews on the live site, plus every one that
a user or a home reported. A hash of the item decides, so each is drawn once, when it first goes live, and
again if its text changes. A missed day or a second run changes nothing.

PAGES rows are never deleted, so a review's text is not copied there: it has to go when its author asks.
"""

import argparse
import hashlib
import json
import sqlite3
from collections.abc import Iterator
from datetime import datetime
from zoneinfo import ZoneInfo

from fcc_etl import config, d1, verify, workdb
from fcc_etl.jobs import JobContext, JobResult

SHARE = 0.02
SEED = "spot-check-1"


def drawn(*parts: str) -> bool:
    digest = hashlib.sha256("\n".join([SEED, *parts]).encode()).digest()
    return int.from_bytes(digest[:8]) < SHARE * 2**64


def summaries(value: object, source_url: str | None = None) -> Iterator[dict]:
    """Every AI item shown on a facility page, with the link to its report."""
    if isinstance(value, dict):
        source_url = value.get("source_url", source_url)
        if value.get("check") == "passed" and value.get("plain"):
            yield value | {"source_url": source_url}
        value = list(value.values())
    if isinstance(value, list):
        for child in value:
            yield from summaries(child, source_url)


def _summary(slug: str, item: dict) -> dict:
    return {
        "kind": "summary",
        "facility_slug": slug,
        "item_id": item["id"],
        "text": item["plain"],
        "quotes": item["quotes"],
        "source_sentences": item["source_sentences"],
        "source_url": item["source_url"],
        "checks": [{"name": name, "passed": True} for name in verify.CHECKS],
    }


def _review(slug: str, review_id: int) -> dict:
    return {
        "kind": "review",
        "facility_slug": slug,
        "item_id": str(review_id),
        "text": f"Review {review_id}",
        "quotes": [],
        "source_sentences": [],
        "source_url": None,
        "checks": [],
    }


def spot_check(
    work: sqlite3.Connection, pages: d1.D1, app: d1.D1, day: str, *, track: bool = True
) -> JobResult:
    """Without `track`, every built page counts as published, as in the publish job."""
    found: dict[str, dict] = {}

    def add(key: str, reason: str, item: dict) -> None:
        found[key] = {"id": key, "sample_date": day, "reason": reason} | item

    for review in app.select("SELECT id, facility_slug FROM reviews WHERE status = 'published'"):
        if drawn("review", str(review["id"])):
            add(f"review-{review['id']}", "sample", _review(review["facility_slug"], review["id"]))

    # Several reports of one item are one row. A later report brings it up again.
    reported = app.select(
        "SELECT max(p.id) AS id, max(p.status = 'open') AS open,"
        " p.object_type, p.object_id, p.facility_id, p.facility_slug,"
        " r.id AS review_id, r.facility_slug AS review_slug"
        " FROM reports p LEFT JOIN reviews r ON p.object_type = 'review' AND CAST(r.id AS TEXT) = p.object_id"
        " WHERE p.object_type IN ('ai_item', 'review')"
        " GROUP BY p.object_type, p.object_id, p.facility_id, p.facility_slug"
    )
    waiting: dict[str, list[dict]] = {}
    missing = 0
    for report in reported:
        if report["object_type"] == "ai_item":
            waiting.setdefault(report["object_id"], []).append(report)
        elif report["review_id"] is None:
            missing += report["open"]
        else:
            item = _review(report["review_slug"], report["review_id"])
            add(f"reported-{report['id']}", "reported", item)

    live = "published_hash = hash" if track else "1"
    outputs = work.execute(f"SELECT key, json, {live} AS live FROM page_outputs WHERE kind = 'facility'")
    for slug, text, is_live in outputs:
        page = json.loads(text)
        for item in summaries(page):
            row = _summary(slug, item)
            version = json.dumps([row["text"], row["quotes"]])
            if is_live and drawn(slug, item["id"], version):
                digest = hashlib.sha256(version.encode()).hexdigest()[:12]
                add(f"summary-{slug}-{item['id']}-{digest}", "sample", row)
            for report in waiting.get(item["id"], []):
                if report["facility_slug"] == slug or report["facility_id"] == page["facility_id"]:
                    add(f"reported-{report['id']}", "reported", row)
    ai_reports = {f"reported-{r['id']}" for reports in waiting.values() for r in reports if r["open"]}
    missing += len(ai_reports - found.keys())

    rows = [
        {"id": key, "sample_date": day, "json": json.dumps(item, ensure_ascii=False)}
        for key, item in found.items()
    ]
    # Compared by id, so only new ones are sent and the others keep their date.
    sent = pages.upsert_changed("spot_check_items", rows, "id", hash_col="id")
    message = f"Spot-check: {sent} new."
    if missing:
        message += f" {missing} open reports are about items no longer on the site: see /admin/reports."
    return JobResult(message=message)


def live_databases() -> tuple[d1.D1, d1.D1]:
    account, token = config.require("CLOUDFLARE_ACCOUNT_ID"), config.require("CF_ETL_TOKEN")
    pages, app = (
        d1.D1(name, database_id=config.require(f"FCC_D1_{name}_ID"), account_id=account, token=token)
        for name in ("PAGES", "APP")
    )
    return pages, app


def run(ctx: JobContext) -> JobResult:
    parser = argparse.ArgumentParser(prog="spot_check")
    parser.add_argument("--local", nargs="?", const=d1.ROOT / ".wrangler" / "state", metavar="DIR")
    local = parser.parse_args(ctx.args).local
    if local:
        pages, app = d1.D1.local("fcc-pages-local", local), d1.D1.local("fcc-app-local", local)
    else:
        pages, app = live_databases()
    work = workdb.connect()
    try:
        today = datetime.now(ZoneInfo("America/Los_Angeles")).date().isoformat()
        return spot_check(work, pages, app, today, track=not local)
    except d1.D1Error as error:
        return JobResult(ok=False, message=f"Stopped, run again to finish: {error}")
    finally:
        work.close()
