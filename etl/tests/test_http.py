import io
import socket
import threading

import pytest
import requests
from requests.adapters import BaseAdapter

from fcc_etl import http
from fcc_etl.http import BlockedURL, CircuitOpen, Fetcher, FetchError

UA = "FamilyCareCheck-DataBot/1.0 (+https://familycarecheck.com/about/data)"


class Clock:
    now = 1_800_000_000.0

    def time(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class FakeWeb(BaseAdapter):
    """Answers from `pages`: url -> one (status, headers, body), or a list to work through."""

    def __init__(self, clock):
        super().__init__()
        self.clock, self.pages, self.calls = clock, {}, []
        self.busy = self.overlapped = False

    def send(self, request, **kwargs):
        self.overlapped |= self.busy
        self.busy = True
        threading.Event().wait(0.01)  # long enough for another thread to barge in
        self.calls.append((request.url, self.clock.now, request.headers["User-Agent"], kwargs["verify"]))
        page = self.pages.get(request.url, (404, {}, b""))
        status, headers, body = page.pop(0) if isinstance(page, list) else page
        response = requests.Response()
        response.status_code, response.url, response.request = status, request.url, request
        response.headers.update(headers)
        response.raw = io.BytesIO(body)
        self.busy = False
        return response

    def close(self):
        pass

    @property
    def urls(self):
        return [url for url, *_ in self.calls]

    def gaps(self, url=None):
        """Seconds between requests (to one url)."""
        at = [when for called, when, *_ in self.calls if url in (None, called)]
        return [round(b - a, 3) for a, b in zip(at, at[1:], strict=False)]


@pytest.fixture
def web(monkeypatch):
    def no_network(*args, **kwargs):
        raise AssertionError("a test tried to use the network")

    monkeypatch.setattr(socket.socket, "connect", no_network)
    monkeypatch.setattr(socket, "getaddrinfo", no_network)
    clock = Clock()
    monkeypatch.setattr(http, "time", clock)
    return FakeWeb(clock)


@pytest.fixture
def fetcher(web, tmp_path):
    fetcher = Fetcher(state_dir=tmp_path)
    fetcher.session.mount("https://", web)
    return fetcher


@pytest.mark.parametrize(
    "url",
    [
        "https://www.cdph.ca.gov/Programs/CHCQ/LCP/CalHealthFind/_vti_bin/HFCISService.svc/GetResultsByFacID",
        "https://www.cdph.ca.gov/%5FLayouts/15/start.aspx",
        "https://cdph.ca.gov/_catalogs/x",
        "https://data.chhs.ca.gov/api/3/action/package_list",
        "https://data.chhs.ca.gov/datastore/dump/1",
        "https://www.canhr.org/",
        "https://www.google.com/maps/place/x",
        "https://maps.google.co.uk/",
        "https://ccld.dss.ca.gov/transparencyapi/api/FacilityDetail/1",
    ],
)
def test_blocklisted_url_raises_before_any_request(fetcher, web, url):
    with pytest.raises(BlockedURL):
        fetcher.get(url)
    assert web.calls == []


def test_robots_txt_is_obeyed_also_after_a_redirect(fetcher, web):
    rules = b"User-agent: *\nDisallow: /private\nAllow: /private/ok\nDisallow: /*.gz$\nCrawl-delay: 10\n"
    web.pages = {
        "https://a.gov/robots.txt": (200, {}, rules),
        "https://a.gov/private/ok": (200, {}, b"fine"),
        "https://a.gov/moved": (302, {"Location": "/private/x"}, b""),
        "https://down.gov/robots.txt": (503, {}, b""),
    }
    assert fetcher.get("https://a.gov/private/ok").content == b"fine"
    for path in ("private/x", "%70rivate/x", "file.gz", "moved"):
        with pytest.raises(BlockedURL):
            fetcher.get(f"https://a.gov/{path}")
    assert web.urls == ["https://a.gov/robots.txt", "https://a.gov/private/ok", "https://a.gov/moved"]
    assert web.gaps()[-1] >= 10

    with pytest.raises(FetchError):  # rules unknown, so the page is never requested
        fetcher.get("https://down.gov/page")
    assert "https://down.gov/page" not in web.urls


@pytest.mark.parametrize(("host", "gap"), [("a.gov", 1), ("www.cdph.ca.gov", 3)])
def test_one_request_per_host_at_a_time_and_spaced_out(fetcher, web, tmp_path, host, gap):
    url = f"https://{host}/"
    web.pages = {url: (200, {}, b"")}
    other_job = Fetcher(state_dir=tmp_path)
    other_job.session.mount("https://", web)
    threads = [threading.Thread(target=f.get, args=(url,)) for f in (fetcher, other_job) * 2]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert web.urls.count(url) == 4
    assert not web.overlapped
    assert min(web.gaps()) >= gap
    assert {(agent, verify) for *_, agent, verify in web.calls} == {(UA, http.certifi.where())}


def test_retries_with_growing_backoff_and_honours_retry_after(fetcher, web):
    url = "https://a.gov/"
    web.pages = {url: [(429, {"Retry-After": "90"}, b""), (500, {}, b""), (503, {}, b""), (200, {}, b"ok")]}
    assert fetcher.get(url).content == b"ok"
    first, second, third = web.gaps(url)
    assert first >= 90
    assert 2 <= second <= 6
    assert 4 <= third <= 12


def test_gives_up_after_5_retries_and_never_comes_back_early(fetcher, web):
    web.pages = {
        "https://a.gov/": (500, {}, b""),
        "https://b.gov/": (429, {"Retry-After": "86400"}, b""),
    }
    with pytest.raises(FetchError) as error:
        fetcher.get("https://a.gov/")
    assert error.value.status == 500
    assert web.urls.count("https://a.gov/") == 6

    for _ in range(2):
        with pytest.raises(FetchError):
            fetcher.get("https://b.gov/")
    assert web.urls.count("https://b.gov/") == 1


def test_retries_0_makes_one_attempt_and_the_default_still_retries(fetcher, web):
    url = "https://a.gov/"
    web.pages = {url: (503, {}, b"")}
    with pytest.raises(FetchError) as error:
        fetcher.request("POST", url, retries=0)
    assert error.value.status == 503
    assert web.urls.count(url) == 1

    with pytest.raises(FetchError):
        fetcher.request("POST", url)
    assert web.urls.count(url) == 1 + 6


def test_circuit_breaker_opens_after_20_failures_in_a_row(fetcher, web):
    web.pages = {"https://a.gov/bad": (403, {}, b""), "https://a.gov/ok": (200, {}, b"")}

    def fail(times):
        for _ in range(times):
            with pytest.raises(FetchError) as error:
                fetcher.get("https://a.gov/bad")
            assert error.value.status == 403

    fail(19)
    fetcher.get("https://a.gov/ok")  # starts the count again
    fail(20)
    sent = len(web.calls)
    with pytest.raises(CircuitOpen):
        fetcher.get("https://a.gov/ok")
    assert len(web.calls) == sent


def test_curl_takes_over_only_when_certifi_cannot_verify(fetcher, web, monkeypatch, tmp_path):
    # A TLS fault mid-download is retried after a pause. Only a bad certificate goes to curl.
    faults = ["UNEXPECTED_EOF", "CERTIFICATE_VERIFY_FAILED", "CERTIFICATE_VERIFY_FAILED"]

    def bad_chain(request, **kwargs):
        raise requests.exceptions.SSLError(faults.pop(0))

    curl = tmp_path / "bin" / "curl"
    curl.parent.mkdir()
    curl.write_text(
        '#!/bin/sh\necho "$@" > "$0.args"\ncat > "$0.stdin"\n'
        "while [ $# -gt 0 ]; do case $1 in --dump-header) h=$2;; --output) o=$2;; esac; shift; done\n"
        'printf "HTTP/2 200\\r\\netag: x1\\r\\n\\r\\n" > "$h"; printf body > "$o"\n'
    )
    curl.chmod(0o755)
    monkeypatch.setenv("PATH", str(curl.parent), prepend=":")
    monkeypatch.setattr(web, "send", bad_chain)

    response = fetcher.get("https://a.gov/x", headers={"X-Key": "k1"})
    assert (response.status_code, response.headers["ETag"], response.content) == (200, "x1", b"body")
    assert faults == []
    arguments = (curl.parent / "curl.args").read_text()
    assert "--insecure" not in arguments and " -k" not in arguments and "k1" not in arguments
    assert f'header = "User-Agent: {UA}"' in (curl.parent / "curl.stdin").read_text()
