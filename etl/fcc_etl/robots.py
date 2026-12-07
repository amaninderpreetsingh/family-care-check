"""What we may fetch: the hard blocklist, and robots.txt rules (RFC 9309).

`urllib.robotparser` ignores wildcards and longest-match, which our sources' files rely on.
"""

import re
from dataclasses import dataclass
from urllib.parse import unquote, urlsplit

from fcc_etl.config import USER_AGENT

BOT = USER_AGENT.split("/")[0].lower()

# Path segments we never fetch, anywhere in the path, on the host and its subdomains.
BLOCKED_SEGMENTS = {
    "cdph.ca.gov": {"_vti_bin", "_layouts", "_catalogs"},
    "data.chhs.ca.gov": {"api", "datastore"},
}
GOOGLE = re.compile(r"(.+\.)?google(\.[a-z]{2,3}){1,2}")


class BlockedURL(Exception):
    """We must not fetch this URL. Never retry it or work around it."""


def host_of(url: str) -> str:
    return (urlsplit(url).hostname or "").rstrip(".")


def in_domain(host: str, domain: str) -> bool:
    return host == domain or host.endswith(f".{domain}")


def check_blocklist(url: str) -> None:
    """Raises BlockedURL for anything on the hard blocklist, whatever robots.txt says."""
    parts = urlsplit(url)
    host = host_of(url)
    segments = unquote(parts.path).lower().replace("\\", "/").split("/")
    first = next(filter(None, segments), "")

    if parts.scheme not in ("http", "https") or not host:
        raise BlockedURL("Only http and https addresses can be fetched")
    if in_domain(host, "canhr.org"):
        raise BlockedURL("canhr.org does not allow bots")
    if host == "ccld.dss.ca.gov":
        raise BlockedURL("Use www.ccld.dss.ca.gov: the bare host only returns errors")
    if (
        host in ("maps.app.goo.gl", "maps.googleapis.com")
        or (GOOGLE.fullmatch(host) and (first == "maps" or "maps" in host.split(".")))
        or (host == "goo.gl" and first == "maps")
    ):
        raise BlockedURL("Google Maps must not be scraped")
    for domain, blocked in BLOCKED_SEGMENTS.items():
        if in_domain(host, domain) and (hit := blocked.intersection(segments)):
            raise BlockedURL(f"{domain} /{hit.pop()}/ is off limits")


def _normalize(path: str) -> str:
    """One spelling per path, so `%5F` and `_` match. Keeps an encoded slash apart from a real one."""
    return re.sub(
        "%[0-9a-fA-F]{2}",
        lambda m: "%2F" if m[0].upper() == "%2F" else unquote(m[0], "latin-1"),
        path.encode().decode("latin-1"),
    )


def _matches(pattern: str, path: str) -> bool:
    end = r"\Z" if pattern.endswith("$") else ""
    parts = pattern.removesuffix("$").split("*")
    return re.match(".*".join(map(re.escape, parts)) + end, path, re.DOTALL) is not None


@dataclass(frozen=True)
class Rules:
    """The robots.txt rules that apply to our bot."""

    rules: tuple[tuple[str, bool], ...] = ()
    """(path pattern, allowed)"""
    crawl_delay: float = 0

    def allows(self, url: str) -> bool:
        parts = urlsplit(url)
        path = _normalize((parts.path or "/") + (f"?{parts.query}" if parts.query else ""))
        hits = [(len(pattern), allowed) for pattern, allowed in self.rules if _matches(pattern, path)]
        return max(hits)[1] if hits else True  # the longest pattern wins; on a tie, Allow does


def parse(text: str) -> Rules:
    groups: dict[str, list[tuple[str, str]]] = {}
    agents: list[str] = []
    in_header = False
    for line in text.removeprefix("﻿").splitlines():
        key, colon, value = line.partition("#")[0].partition(":")
        key, value = key.strip().lower(), value.strip()
        if not colon:
            continue
        if key == "user-agent":
            if not in_header:
                agents = []
            agents.append(value.split("/")[0].strip().lower())
            groups.setdefault(agents[-1], [])
            in_header = True
        elif key in ("allow", "disallow", "crawl-delay"):
            in_header = False
            for agent in agents:
                groups[agent].append((key, value))

    ours = groups.get(BOT, groups.get("*", []))
    delays = [float(v) for k, v in ours if k == "crawl-delay" and re.fullmatch(r"[0-9]+(\.[0-9]+)?", v)]
    return Rules(
        rules=tuple((_normalize(v), k == "allow") for k, v in ours if k != "crawl-delay" and v),
        crawl_delay=max(delays, default=0),
    )
