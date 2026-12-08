"""How jobs download from a source: polite, robots-checked, with an honest user agent.

    response = Fetcher().get(url)  # a requests.Response: 2xx, or 304 if you sent If-None-Match
"""

import email.utils
import fcntl
import random
import subprocess
import tempfile
import time
from collections import Counter
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import TextIO
from urllib.parse import urljoin, urlsplit

import certifi
import requests

from fcc_etl import robots
from fcc_etl.config import USER_AGENT, WORK_DIR
from fcc_etl.robots import BlockedURL

MAX_RETRIES = 5
MAX_FAILURES = 20
MAX_REDIRECTS = 5
MAX_WAIT = 600
"""Seconds. A host that asks for a longer pause is left alone until a later run."""
CONNECT_TIMEOUT, READ_TIMEOUT = 15, 120
ROBOTS_TTL = 24 * 3600
REDIRECTS = (301, 302, 303, 307, 308)


class FetchError(Exception):
    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status


class CircuitOpen(FetchError):
    """The host failed 20 times in a row. Stop the job."""


class Fetcher:
    """Use one per job run: the circuit breaker counts each host's failures for its lifetime."""

    def __init__(self, state_dir: Path = WORK_DIR / "hosts"):
        self.state_dir = state_dir
        self.session = requests.Session()
        self.session.trust_env = False  # no .netrc logins, no CA bundle overrides
        self.session.verify = certifi.where()
        self._failures: Counter[str] = Counter()
        self._robots: dict[str, tuple[float, robots.Rules]] = {}

    def get(self, url: str, **kwargs) -> requests.Response:
        return self.request("GET", url, **kwargs)

    def request(self, method: str, url: str, *, retries: int = MAX_RETRIES, **kwargs) -> requests.Response:
        """Takes `params`, `headers`, `data`, `files` and `json`, like requests.

        `retries=0` is for a caller with its own way to try again. robots.txt keeps the normal retries.

        Raises BlockedURL if we must not fetch it, or FetchError (with `.status`) if it failed.
        """
        return self._follow(requests.Request(method, url, **kwargs), check_robots=True, retries=retries)

    def _follow(
        self, request: requests.Request, check_robots: bool, retries: int = MAX_RETRIES
    ) -> requests.Response:
        """Sends the request and follows redirects, checking every address before contacting it."""
        for _ in range(MAX_REDIRECTS + 1):
            try:
                prepared = self.session.prepare_request(request)
            except requests.RequestException as error:
                raise FetchError(f"Bad address: {type(error).__name__}") from None
            prepared.headers["User-Agent"] = USER_AGENT
            url = prepared.url
            robots.check_blocklist(url)
            crawl_delay = 0.0
            if check_robots:
                rules = self._rules(url)
                if not rules.allows(url):
                    raise BlockedURL(f"robots.txt disallows {_safe(url)}")
                crawl_delay = rules.crawl_delay
            response = self._send(prepared, crawl_delay, retries)
            if response.status_code not in REDIRECTS:
                return response
            location = response.headers.get("Location")
            if prepared.method != "GET" or not location:
                raise FetchError(f"Unexpected redirect from {_safe(url)}", response.status_code)
            target = urljoin(url, location)
            # Keys in headers stay with the site they were meant for.
            headers = request.headers if _origin(target) == _origin(url) else {}
            request = requests.Request("GET", target, headers=headers)
        raise FetchError(f"Too many redirects, the last from {_safe(url)}")

    def _rules(self, url: str) -> robots.Rules:
        origin = _origin(url)
        fetched_at, rules = self._robots.get(origin, (0.0, None))
        if rules is None or time.time() - fetched_at > ROBOTS_TTL:
            try:
                response = self._follow(requests.Request("GET", f"{origin}/robots.txt"), check_robots=False)
                rules = robots.parse(response.content.decode("utf-8", "replace"))
            except FetchError as error:
                # No robots.txt means no rules (RFC 9309). If we couldn't find out, we don't fetch.
                if error.status is None or not 400 <= error.status < 500 or error.status == 429:
                    raise
                rules = robots.Rules()
            self._robots[origin] = (time.time(), rules)
        return rules

    def _send(
        self, prepared: requests.PreparedRequest, crawl_delay: float, retries: int
    ) -> requests.Response:
        """One address, with retries. Returns a 2xx, 304 or redirect response."""
        url, host = _safe(prepared.url), robots.host_of(prepared.url)
        delay = max(3 if robots.in_domain(host, "cdph.ca.gov") else 1, crawl_delay)
        with self._turn(host) as turn:
            for attempt in range(retries + 1):
                if self._failures[host] >= MAX_FAILURES:
                    raise CircuitOpen(f"{host} failed {MAX_FAILURES} times in a row")
                turn.wait()
                status, pause = None, 0.0
                try:
                    response = self._transfer(prepared)
                    status, pause = response.status_code, _retry_after(response)
                    problem = f"HTTP {status}"
                except requests.RequestException as error:
                    problem = type(error).__name__  # its text can hold the full URL, keys included
                finally:
                    turn.set_next(time.time() + max(delay, pause))

                if status is not None and (200 <= status < 300 or status == 304 or status in REDIRECTS):
                    self._failures[host] = 0
                    return response
                if status in (404, 410):  # the host is fine, the page isn't there
                    self._failures[host] = 0
                    break
                self._failures[host] += 1
                if status is not None and status != 429 and status < 500:
                    break
                backoff = 2 ** (attempt + 1) * random.uniform(0.5, 1.5)
                turn.set_next(time.time() + max(delay, pause + random.random(), backoff))
        raise FetchError(f"{problem} from {url}", status)

    def _transfer(self, prepared: requests.PreparedRequest) -> requests.Response:
        try:
            return self.session.send(
                prepared, timeout=(CONNECT_TIMEOUT, READ_TIMEOUT), allow_redirects=False
            )
        except requests.exceptions.SSLError as error:
            # Other TLS faults can come after the request was sent, so they wait for a normal retry.
            if prepared.method != "GET" or "CERTIFICATE_VERIFY_FAILED" not in str(error):
                raise
            return _curl(prepared)

    @contextmanager
    def _turn(self, host: str) -> Iterator["_Turn"]:
        """Holds the host's lock file: one request at a time, across threads and running jobs."""
        self.state_dir.mkdir(parents=True, exist_ok=True)
        with open(self.state_dir / host, "a+") as file:
            fcntl.flock(file, fcntl.LOCK_EX)
            yield _Turn(host, file)


class _Turn:
    """The lock file's text is the earliest time the host may be contacted again."""

    def __init__(self, host: str, file: TextIO):
        self.host, self.file = host, file

    def set_next(self, when: float) -> None:
        self.file.truncate(0)
        self.file.write(str(when))
        self.file.flush()

    def wait(self) -> None:
        self.file.seek(0)
        seconds = float(self.file.read() or 0) - time.time()
        if seconds > MAX_WAIT:
            raise FetchError(f"{self.host} asked us to wait {seconds:.0f} more seconds")
        if seconds > 0:
            time.sleep(seconds)


def _origin(url: str) -> str:
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


def _safe(url: str) -> str:
    """For messages: no query string, which can hold a key."""
    return url.partition("?")[0]


def _retry_after(response: requests.Response) -> float:
    value = response.headers.get("Retry-After", "").strip()
    if value.isdecimal():
        return float(value)
    try:
        return max(0.0, email.utils.parsedate_to_datetime(value).timestamp() - time.time())
    except ValueError:
        return 0.0


def _curl(prepared: requests.PreparedRequest) -> requests.Response:
    """For sites whose certificates certifi can't verify. curl verifies them with its own CAs."""

    def quote(text: str) -> str:
        return '"' + text.replace("\\", "\\\\").replace('"', '\\"') + '"'

    # The URL and headers go through stdin, so keys never show up in the process list.
    config = [f"url = {quote(prepared.url)}"]
    for name, value in prepared.headers.items():
        if name.lower() not in ("accept-encoding", "connection"):
            config.append(f"header = {quote(f'{name}: {value}')}")
    with tempfile.TemporaryDirectory() as folder:
        head, body = Path(folder, "head"), Path(folder, "body")
        command = ["curl", "-q", "--silent", "--globoff", "--noproxy", "*", "--proto", "=https"]
        command += ["--connect-timeout", str(CONNECT_TIMEOUT)]
        command += ["--speed-limit", "1", "--speed-time", str(READ_TIMEOUT)]
        command += ["--dump-header", str(head), "--output", str(body), "--config", "-"]
        result = subprocess.run(command, input="\n".join(config).encode(), capture_output=True)
        if result.returncode:
            raise requests.ConnectionError(f"curl exit code {result.returncode}")

        # An interim response (like 103) comes first, so the last block is the real one.
        block = head.read_text("latin-1").strip().split("\n\n")[-1]
        status_line, *lines = block.split("\n")
        response = requests.Response()
        response.status_code = int(status_line.split()[1])
        response.url, response.request = prepared.url, prepared
        for line in lines:
            name, _, value = line.partition(":")
            response.headers[name.strip()] = value.strip()
        response.encoding = requests.utils.get_encoding_from_headers(response.headers)
        response._content = body.read_bytes() if body.exists() else b""
        response._content_consumed = True  # lets iter_lines() work
        return response
