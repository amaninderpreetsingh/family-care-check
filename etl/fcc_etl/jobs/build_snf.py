"""Builds the page of every nursing home on Medicare's list into `page_outputs`, and of those that left it.

    python -m fcc_etl run build_snf      # after crosswalk and verify_summaries, before build_index

Pages outside California stay out of search engines until their state is in FCC_US_INDEX_STATES ("nv,or").
A page that can't be built stays as it was. Nothing is deleted.
"""

import gzip
import hashlib
import json
import sqlite3
from collections import defaultdict
from datetime import UTC, date, datetime
from statistics import median

from fcc_etl import config, workdb
from fcc_etl.build import snf
from fcc_etl.build.nearby import Candidate, nearest
from fcc_etl.cms_loader import PENALTIES
from fcc_etl.jobs import JobContext, JobResult, freshness

SOURCES = {source.id: source for source in freshness.SOURCES}
DATES = {"as_of", "agency_date", "fetched_at", "data_changed_at"}
REFRESH_DAYS = 21
"""A page with new dates but no other news waits 3 to 5 weeks, to save the Free plan's daily writes."""
MIN_SHARE = 0.8
"""Stop if Medicare's list is suddenly this much shorter than the pages we have."""
MIN_REPORT_DAYS = 180
"""A money report for a few weeks, after a change of owner, says little."""
MIN_COUNTY_HOMES = 5

HOMES = """
SELECT f.id, f.slug, f.state, f.status, p.lat, p.lng,
  (SELECT id_value FROM facility_ids WHERE facility_id = f.id AND id_type = 'google_place_id'
    ORDER BY source = 'owner' DESC, confidence DESC, id_value LIMIT 1) AS google_place_id
FROM facilities f LEFT JOIN places p ON p.id = f.place_id
WHERE f.kind = 'snf' AND f.status <> 'pending'
ORDER BY f.slug
"""


def build_snf(db: sqlite3.Connection, today: date) -> JobResult:
    homes = db.execute(HOMES).fetchall()
    published = db.execute(
        "SELECT count(*) FROM page_outputs WHERE kind = 'facility' AND json ->> '$.kind' = 'snf'"
        " AND json ->> '$.status' <> 'closed'"
    ).fetchone()[0]
    still_open = sum(home["status"] != "closed" for home in homes)
    if not homes or still_open < MIN_SHARE * published:
        return JobResult(ok=False, message=f"Stopped: {still_open} open nursing homes, {published} pages.")

    loader = _Loader(db)
    indexed = set(config.get("FCC_US_INDEX_STATES").lower().replace(" ", "").split(",")) - {""}
    packed, problems = {}, []
    nearby: dict[int, list[Candidate]] = defaultdict(list)  # by latitude, as there are 15,000
    for row in homes:
        try:
            page = snf.build_page(loader.home(row), loader.averages, indexed, today)
        except ValueError as error:
            problems.append(f"Kept the last page of {row['slug']}: {error}")
            continue
        packed[row["slug"]] = gzip.compress(_dump(page).encode(), 1)  # too big to hold them all as they are
        if page["status"] != "closed" and page["card"]["lat"] is not None:
            nearby[int(page["card"]["lat"])].append(_candidate(page))

    changed = 0
    with db:
        for text in packed.values():
            page = json.loads(gzip.decompress(text))
            if (lat := page["card"]["lat"]) is not None:
                listed = {source["id"] for source in page["sources"]}
                close = (c for degree in range(int(lat) - 1, int(lat) + 2) for c in nearby.get(degree, ()))
                page["nearby"] = nearest(page["card"], (c for c in close if listed.issuperset(c.source_ids)))
            changed += _save(db, page, today)
    message = f"Built {len(packed)} nursing home pages, {changed} of them new or changed."
    return JobResult(ok=not problems, message="\n".join([message, *problems[:50]]))


def _candidate(page: dict) -> Candidate:
    """A page can't cite the state for a neighbor if it has no state record itself, so those two don't mix."""
    ids = {source["id"] for source in page["sources"]} & {"cms", "cdph"}
    as_of = max(source["as_of"] for source in page["sources"] if source["id"] in ids)
    return Candidate(page["card"], sorted(ids, reverse=True), as_of)


class _Loader:
    def __init__(self, db: sqlite3.Connection):
        self.db = db
        self.releases = {row["id"]: row for row in db.execute("SELECT * FROM source_releases")}
        self.cdph = self._latest("cdph")
        # The state's file goes back about 5 years, and we keep what drops out of it.
        first = db.execute("SELECT min(issue_date) FROM cdph_penalties").fetchone()[0]
        self.fines_since = first and f"{first[:7]}-01"
        self.chf = db.execute(
            "SELECT max(fetched_at) FROM source_documents WHERE kind IN ('chf_1424', 'chf_2567')"
        ).fetchone()[0]
        self.averages = self._averages()

    def _all(self, sql: str, *params) -> list[dict]:
        return [dict(row) for row in self.db.execute(sql, params)]

    def _rows(self, dataset: str, ccn: str | None = None) -> list[dict]:
        """A dataset's rows for one home, or the ones that aren't about a home."""
        sql = "SELECT data FROM cms_rows WHERE dataset = ? AND ccn IS ? ORDER BY rowid"
        return [json.loads(row["data"]) for row in self.db.execute(sql, (dataset, ccn))]

    def _latest(self, source: str) -> sqlite3.Row | None:
        loaded = [r for r in self.releases.values() if (r["source"], r["status"]) == (source, "loaded")]
        return max(loaded, key=lambda r: (r["fetched_at"], r["id"]), default=None)

    def _averages(self) -> snf.Averages:
        intervals = {
            row["Measure Code"]: (
                snf.iso_day(row.get("Data Collection Period From Date")),
                snf.iso_day(row.get("Data Collection Period Through Date")),
            )
            for row in self._rows("qmdc-9999")
        }
        values: dict[str, dict[str, list[float]]] = defaultdict(lambda: defaultdict(list))
        for report in self._all(
            "SELECT * FROM hcai_reports WHERE comparable = 'Comparable' AND license_category = 'SNF'"
            " AND year = (SELECT max(year) FROM hcai_reports)"
        ):
            for column in snf.PLAUSIBLE:
                if (value := snf.plausible(report, column)) is not None:
                    values["ca"][column].append(value)
                    values[report["county"]][column].append(value)
        shares = self._all(
            "SELECT contract_share AS share FROM pbj_quarters WHERE contract_share IS NOT NULL"
            " AND quarter_start = (SELECT max(quarter_start) FROM pbj_quarters)"
        )
        national = self._rows("5sqm-2qku") + self._rows("5sqm-2qku", "NATION")
        return snf.Averages(
            by_state={row["State or Nation"]: row for row in self._rows("xcdc-v8bm")},
            periods={code: dates for code, dates in intervals.items() if all(dates)},
            national=national,
            medians={
                place: {
                    column: median(found)
                    for column, found in columns.items()
                    if place == "ca" or len(found) >= MIN_COUNTY_HOMES
                }
                for place, columns in values.items()
            },
            temp_median=median(row["share"] for row in shares) if shares else None,
        )

    def home(self, row: sqlite3.Row) -> snf.Home:
        ids = defaultdict(list)
        for id in self.db.execute(
            "SELECT id_type, id_value FROM facility_ids WHERE facility_id = ?"
            " ORDER BY valid_to IS NULL DESC, valid_to DESC, id_value",
            (row["id"],),
        ):
            ids[id["id_type"]].append(id["id_value"])
        ccns, facids = ids["cms_ccn"], ids["cdph_facid"]
        providers = self._in("SELECT * FROM cms_providers WHERE ccn IN", ccns)
        if not providers:
            raise ValueError("not in Medicare's records")
        # A home can get a new Medicare number. Its history stays.
        provider = max(
            providers,
            key=lambda p: (
                p["removed_from_source_at"] is None,
                p["last_seen_on"],
                p["first_seen_on"],
                p["ccn"],
            ),
        )
        provider["data"] = json.loads(provider["data"])
        ccn, listed = provider["ccn"], provider["removed_from_source_at"] is None

        sources = {"cms": self._source("cms", self.releases[provider["last_seen_release_id"]])}
        if not listed:
            sources["cms"]["expected_days"] = None  # final, not late
        state = {}
        if row["state"] == "ca":
            if facids and self.cdph:
                sources["cdph"] = self._source("cdph", self.cdph)
                state["fines"] = self._in(
                    "SELECT * FROM cdph_penalties WHERE replaced_on IS NULL AND cdph_facid IN", facids
                )
                state["fines_since"] = self.fines_since
            if state.get("fines") and self.chf:
                sources["chf"] = _dated("chf", None, self.chf)
                state["narratives"] = self._narratives(row["id"])
            if report := self._report(ids["hcai_oshpd"]):
                sources["hcai"] = self._source("hcai", self.releases[report["release_id"]])
                state["report"] = report
                state["payments"] = self._all(
                    "SELECT amount FROM hcai_related_payments WHERE hcai_id = ? AND period_end = ?",
                    report["hcai_id"],
                    report["period_end"],
                )
            payroll = self._all(
                "SELECT * FROM pbj_quarters WHERE ccn = ? ORDER BY quarter_start DESC LIMIT 1", ccn
            )
            if payroll and listed:
                sources["pbj"] = self._source("pbj", self.releases[payroll[0]["release_id"]])
                state["payroll"] = payroll[0]
        return snf.Home(
            id=row["id"],
            slug=row["slug"],
            state=row["state"],
            status=row["status"],
            provider=provider,
            lat=row["lat"],
            lng=row["lng"],
            ids={
                "ccn": ccn,
                "facid": facids[0] if facids else None,
                "hcai": ids["hcai_oshpd"][0] if ids["hcai_oshpd"] else None,
                "cdss_license": None,
                "google_place_id": row["google_place_id"],
            },
            sources=sources,
            surveys={
                (survey["Survey Date"], survey["Type of Survey"])
                for number in ccns
                for survey in self._rows("svdt-c123", number)
            },
            findings=self._in("SELECT * FROM cms_findings WHERE ccn IN", ccns),
            # Only what Medicare lists now, or listed last for a home that left.
            penalties=self._all(
                "SELECT * FROM cms_penalties WHERE ccn = ?"
                " AND CASE WHEN ? THEN removed_from_source_at IS NULL ELSE last_seen_on ="
                # Some releases have no penalties file.
                " (SELECT max(released_on) FROM cms_loads WHERE dataset = ? AND released_on <= ?) END",
                ccn,
                listed,
                PENALTIES,
                provider["last_seen_on"],
            ),
            owners=self._rows("y2hd-n93e", ccn),
            rehab={measure["Measure Code"]: measure for measure in self._rows("fykj-qjee", ccn)},
            claims={measure["Measure Code"]: measure for measure in self._rows("ijh5-nb2v", ccn)},
            **state,
        )

    def _in(self, sql: str, values: list[str]) -> list[dict]:
        return self._all(f"{sql} ({', '.join('?' * len(values))})", *values)

    def _report(self, hcai_ids: list[str]) -> dict | None:
        reports = self._in("SELECT * FROM hcai_reports WHERE hcai_id IN", hcai_ids)
        long = [r for r in reports if snf.days_between(r["period_start"], r["period_end"]) >= MIN_REPORT_DAYS]
        return max(long, key=lambda r: r["period_end"], default=None)

    def _narratives(self, facility_id: str) -> dict[str, list[dict]]:
        """Passed summaries of the text each report has now, by its address."""
        found = {}
        for document in self._all(
            "SELECT id, source_url, sentences, text_sha256 FROM source_documents WHERE facility_id = ?"
            # A page we couldn't read last time keeps its old text, which may be out of date.
            " AND id IN (SELECT document_id FROM chf_pages WHERE status = 'read')",
            facility_id,
        ):
            items: dict[int, dict] = {}
            for id, plain, sentence_id, text in self.db.execute(
                "SELECT i.id, i.plain_text, q.sentence_id, q.quote_text FROM summaries s"
                " JOIN summary_items i ON i.summary_id = s.id"
                " JOIN summary_quotes q ON q.summary_item_id = i.id"
                " WHERE s.document_id = ? AND s.text_sha256 = ? AND s.status = 'passed'"
                " AND i.\"check\" = 'passed' AND i.allegation IS NULL ORDER BY i.ordinal, q.rowid",
                (document["id"], document["text_sha256"]),
            ):
                item = items.setdefault(id, {"plain": plain, "quotes": []})
                item["quotes"].append({"text": text, "sentence_id": sentence_id})
            sentences = json.loads(document["sentences"])
            for item in items.values():
                cited = {quote["sentence_id"] for quote in item["quotes"]}
                item["sentences"] = [s for s in sentences if s["id"] in cited]
            if items:
                found[document["source_url"]] = list(items.values())
        return found

    def _source(self, id: str, release: sqlite3.Row) -> dict:
        return _dated(id, release["published_date"], release["fetched_at"])


def _dated(id: str, published: str | None, fetched_at: str) -> dict:
    source, fetched = SOURCES[id], datetime.fromisoformat(fetched_at)
    return {
        "id": id,
        "name": source.name,
        "url": source.url,
        "as_of": published or fetched.astimezone(freshness.CALIFORNIA).date().isoformat(),
        "agency_date": published,
        "fetched_at": fetched.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "expected_days": source.expected_days,
    }


def _save(db: sqlite3.Connection, page: dict, today: date) -> bool:
    text = _dump(page)
    stored = db.execute(
        "SELECT json FROM page_outputs WHERE kind = 'facility' AND key = ?", (page["slug"],)
    ).fetchone()
    if stored:
        old = json.loads(stored["json"])
        age = (today - date.fromisoformat(max(s["fetched_at"] for s in old["sources"])[:10])).days
        # Spread over 2 weeks, so they don't all come due on one day.
        wait = REFRESH_DAYS + int(hashlib.sha256(page["slug"].encode()).hexdigest(), 16) % 14
        if stored["json"] == text or (age < wait and _undated(old) == _undated(page)):
            return False
    db.execute(
        "INSERT INTO page_outputs (kind, key, json, hash) VALUES ('facility', ?, ?, ?)"
        " ON CONFLICT (kind, key) DO UPDATE SET json = excluded.json, hash = excluded.hash",
        (page["slug"], text, hashlib.sha256(text.encode()).hexdigest()),
    )
    return True


def _undated(value: object) -> object:
    """Without the dates that change with every release."""
    if isinstance(value, dict):
        return {key: _undated(child) for key, child in value.items() if key not in DATES}
    return [_undated(child) for child in value] if isinstance(value, list) else value


def _dump(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def run(ctx: JobContext) -> JobResult:
    db = workdb.connect()
    try:
        return build_snf(db, datetime.now(freshness.CALIFORNIA).date())
    finally:
        db.close()
