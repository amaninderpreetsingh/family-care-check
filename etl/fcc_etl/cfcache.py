"""Drops changed pages from Cloudflare's cache."""

from collections.abc import Iterable

import requests

from fcc_etl import d1

MAX_URLS = 100  # per request, Free plan


def purge(urls: Iterable[str], *, zone_id: str, token: str, session: requests.Session | None = None) -> int:
    """Purge these exact URLs and return how many. They must match the Worker's cache keys.

    `session` is for test fakes; leave it out to talk to Cloudflare.
    """
    d1.guard_production(zone_id, session=session)
    unique = list(dict.fromkeys(urls))
    session = session or requests.Session()
    url = f"https://api.cloudflare.com/client/v4/zones/{zone_id}/purge_cache"
    for start in range(0, len(unique), MAX_URLS):
        d1.post(session, url, token, {"files": unique[start : start + MAX_URLS]})
    return len(unique)
