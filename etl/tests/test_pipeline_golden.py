"""The whole pipeline on frozen files: every data job through the command line, into a local D1.

scripts/golden-pipeline.sh runs this too, with FCC_GOLDEN_D1 set, and serves the pages from that folder.
The agencies' files are cut from real ones, with people's names changed. The network, R2, the local model
and the builders' clock are fakes.
"""

import csv
import hashlib
import io
import json
import os
import subprocess
import zipfile
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import openpyxl
import requests

from fcc_etl import d1, snapshot, workdb
from fcc_etl.__main__ import main
from fcc_etl.http import FetchError
from fcc_etl.jobs import build_rcfe, build_snf, cms_current, load_job, pbj, places, summarize, zcta
from fcc_etl.llm.ollama import LLMFailed

FIXTURES = Path(__file__).parent / "fixtures"
DEVONSHIRE = "devonshire-oaks-nursing-center-redwood-city-ca"
ATRIA = "atria-at-foster-square-foster-city-ca"
OLD, NEW = "415600980", "415601223"
LOCKED = "Medicines, chemicals and sharp objects were locked away from residents."

# In the order they run for real. publish comes last, below.
JOBS = [
    ["zcta"],
    ["places"],
    ["cms_current"],
    ["cms_archive"],
    ["pbj"],
    ["cdph_sea"],
    ["crosswalk"],
    ["chf_pdfs"],
    ["hcai"],
    ["dhcs_alw"],
    ["cdss_rcfe", "--accept-row-count"],
    ["cdss_reports"],
    ["geocode"],
    ["summarize"],
    ["verify_summaries"],
    ["build_snf"],
    ["build_rcfe"],
    ["build_index"],
]


def read(path):
    return (FIXTURES / path).read_bytes()


def zipped(files):
    with zipfile.ZipFile(buffer := io.BytesIO(), "w") as archive:
        for name, content in files.items():
            archive.writestr(name, content)
    return buffer.getvalue()


def excel(rows):
    book = openpyxl.Workbook()
    for row in rows:
        book.active.append(row)
    book.save(buffer := io.BytesIO())
    return buffer.getvalue()


def reply(content):
    response = requests.Response()
    response.status_code = 200
    response._content = content if isinstance(content, bytes) else json.dumps(content).encode()
    return response


CMS = {
    day: zipped({file.name: file.read_bytes() for file in sorted((FIXTURES / "cms" / day).iterdir())})
    for day in ("2024-06-26", "2026-12-02")
}
PBJ = list(csv.DictReader(io.StringIO(read("pbj/2026q2.csv").decode())))
PLACES = "USPS|GEOID|NAME|ALAND|INTPTLAT|INTPTLONG\nCA|0603092|Atherton town|12988838|37.4539|-122.2033"
PLACE_COUNTIES = b"STATEFP|PLACEFP|COUNTIES\n06|03092|San Mateo County"
REPORTS = {OLD: ["cdss_reports/complaint.html"], NEW: ["golden/atria_prelicensing.html"]}


class Web:
    """Stands in for every website the jobs read. An address it doesn't know fails the test."""

    def get(self, url, params=None):
        return reply(self.find(urlsplit(url)))

    def find(self, url):
        match url.netloc, url.path.rpartition("/")[2]:
            case "www2.census.gov", "tab20_zcta520_county20_natl.txt":
                return read("golden/zcta_county.txt")
            case "www2.census.gov", "st06_ca_place2020.txt":
                return PLACE_COUNTIES
            case "www2.census.gov", name if name.endswith("_place_national.zip"):
                return zipped({"places.txt": PLACES})
            case "www2.census.gov", _:
                return zipped({"zcta.txt": read("golden/zcta.txt")})
            case "data.cms.gov", cms_current.PROVIDERS:
                return {"released": max(CMS)}
            case "data.cms.gov", "relative":
                return {"data": [{"type": "theme", "date": day, "url": f"/{day}.zip"} for day in CMS]}
            case "data.cms.gov", name if name.endswith(".zip"):
                return CMS[name.removesuffix(".zip")]
            case "data.cms.gov", "data.json":
                api = {"format": "API", "accessURL": f"{pbj.API}/q2/data"}
                quarter = {"title": pbj.TITLE, "modified": "2026-10-28", "distribution": [api]}
                return {"dataset": [quarter | {"temporal": [{"startDate": "2026-04-01"}]}]}
            case "data.cms.gov", "stats":
                return {"found_rows": len(PBJ)}
            case "data.cms.gov", "data":
                return PBJ
            case "datavisualization.cdph.ca.gov", _:
                return read("cdph/details.csv")
            case "data.chhs.ca.gov", _:
                return read("golden/cdph_listing.csv")
            case "www.cdph.ca.gov", page:  # with no report online
                return f"<title>{page.removesuffix('.aspx')}</title>".encode()
            case "www.ccld.dss.ca.gov", "DownloadStateData":
                return b"\n".join(read("cdss/rcfe.csv").splitlines()[:3])  # the two Atria licenses
            case "www.ccld.dss.ca.gov", "FacilityReports":
                query = parse_qs(url.query)
                reports, index = REPORTS[query["facNum"][0]], int(query["inx"][0])
                if index >= len(reports):
                    raise FetchError("HTTP 400", 400)
                return read(reports[index])
            case "www.ccld.dss.ca.gov", license:
                return read(f"cdss/detail_{license}.json")
        raise AssertionError(f"no frozen file for {url.geturl()}")

    def request(self, method, url, *, files, data, retries):
        """The Census geocoder. Only Atria needs it: Medicare's file has Devonshire's location."""
        assert urlsplit(url).netloc == "geocoding.geo.census.gov"
        out = io.StringIO()
        for id, *address in csv.reader(io.StringIO(files["addressFile"][1].decode())):
            assert address[0].upper().startswith("707 THAYER")
            match = ["Match", "Exact", "707 THAYER LN, FOSTER CITY, CA, 94404", "-122.26892,37.55936"]
            csv.writer(out).writerow([id, ", ".join(address), *match, "1", "L"])
        return reply(out.getvalue().encode())


class R2:
    def __init__(self, uploads):
        self.files = {
            f"uploads/{source}/2026-12-01/{hashlib.sha256(content).hexdigest()}.bin": content
            for source, content in uploads
        }

    def put_object(self, *, Bucket, Key, Body):
        self.files[Key] = Body

    def get_object(self, *, Bucket, Key):
        return {"Body": io.BytesIO(self.files[Key])}

    def get_paginator(self, name):
        return self

    def paginate(self, *, Bucket, Prefix):
        now = datetime.now(UTC)
        return [{"Contents": [{"Key": k, "LastModified": now} for k in self.files if k.startswith(Prefix)]}]


class Model:
    """The local model. It sums up one report, and has no answer for the other."""

    model = "fake"

    def chat(self, messages, schema):
        for line in messages[-1]["content"].splitlines():
            id, _, text = line.removeprefix("[").partition("] ")
            if text.startswith("Medication, chemicals, toxins"):
                item = {"allegation_id": None, "sentence_ids": [id], "plain_text": LOCKED}
                return {"items": [item | {"topic": "medicine", "harm_level": "none"}], "bottom_line": LOCKED}
        raise LLMFailed("no answer")


class FrozenClock(datetime):
    """The day the files are from. Old findings drop off a page as the years pass."""

    @classmethod
    def now(cls, tz=None):
        return cls(2026, 12, 7, 12, tzinfo=tz)


def test_pipeline_keeps_devonshires_harm_finding_and_links_the_atria_licenses(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("FCC_WORKDB_PATH", str(tmp_path / "work.sqlite"))
    money = json.loads(read("hcai/2025.json"))
    hcai = [("hcai", excel(money[name])) for name in ("selected", "complete")]
    r2 = R2([*hcai, ("dhcs", read("hcai/alw.csv"))])
    for name, *_ in JOBS:
        monkeypatch.setattr(load_job(name), "Fetcher", Web, raising=False)
        monkeypatch.setattr(load_job(name), "r2_client", lambda: r2, raising=False)
    monkeypatch.setattr(snapshot, "r2_client", lambda: r2)
    monkeypatch.setattr(summarize, "Ollama", Model)
    for builder in (build_snf, build_rcfe):
        monkeypatch.setattr(builder, "datetime", FrozenClock)
    # The frozen files have a few rows each.
    monkeypatch.setattr(zcta, "MIN_ROWS", 1)
    monkeypatch.setattr(places, "MIN_ROWS", 1)
    monkeypatch.setattr(pbj, "MIN_HOMES", 1)

    for job in JOBS:
        assert main(["run", *job]) == 0, f"{job[0]}: {capsys.readouterr().out}"

    work = workdb.connect()
    outputs = work.execute("SELECT key, json FROM page_outputs WHERE kind = 'facility'").fetchall()
    work.close()
    pages = {key: json.loads(text) for key, text in outputs}
    assert pages.keys() == {DEVONSHIRE, ATRIA, f"{ATRIA}-license-{OLD}"}

    devonshire = pages[DEVONSHIRE]
    # Only the 2024 release has it.
    harm = [
        (finding["tag"], finding["severity"], finding["in_current_source"])
        for inspection in devonshire["record"]["inspections"]
        if (inspection["date"], inspection["type"]) == ("2023-08-01", "federal")
        for finding in inspection["findings"]
    ]
    assert harm == [("F0689", "G", False)]
    # Each job's data got there.
    assert {s["id"] for s in devonshire["sources"]} == {"cms", "cms_archive", "cdph", "hcai", "pbj"}

    new, old = pages[ATRIA], pages[f"{ATRIA}-license-{OLD}"]
    assert (new["owner_change"]["role"], new["owner_change"]["other_slug"]) == ("new", old["slug"])
    assert (old["owner_change"]["role"], old["owner_change"]["other_slug"]) == ("previous", new["slug"])
    assert LOCKED in json.dumps(new["record"]["rcfe_reports"])

    if not d1.WRANGLER.exists():  # CI's Python job. Its e2e job has wrangler, and runs this too.
        return
    folder = os.environ.get("FCC_GOLDEN_D1") or str(tmp_path / "d1")
    subprocess.run(
        [d1.WRANGLER, "d1", "migrations", "apply", "PAGES", "--local", "--persist-to", folder],
        cwd=d1.ROOT,
        check=True,
        capture_output=True,
    )
    assert main(["run", "publish", "--local", folder]) == 0, capsys.readouterr().out
    stored = d1.D1.local("fcc-pages-local", folder).select("SELECT slug FROM facility_pages")
    assert {row["slug"] for row in stored} == pages.keys()
