import type { APIContext } from 'astro';
import { afterEach, expect, test, vi } from 'vitest';
import * as access from '../../../src/lib/auth/access';
import { env } from '../../../src/lib/env';
import { onRequest } from '../../../src/middleware';

afterEach(() => vi.restoreAllMocks());

const html = (init?: ResponseInit) =>
  new Response('<p>page</p>', { ...init, headers: { 'Content-Type': 'text/html', ...init?.headers } });

/** Sends a GET through the middleware. The page runs one D1 query, like a real one. */
async function get(path: string, page: () => Response = html, cookies: string[] = [], astro = { path, route: path }) {
  const url = new URL(astro.path, 'https://cache.test');
  const context = {
    request: new Request(new URL(path, url)),
    url,
    routePattern: astro.route,
    isPrerendered: false,
    cookies: { headers: () => cookies.values() },
  } as unknown as APIContext;
  return (await onRequest(context, async () => {
    await env.PAGES.prepare('SELECT 1').first();
    return page();
  })) as Response;
}

/** Asks twice, with time in between for the first answer to be stored. */
async function repeat(...args: Parameters<typeof get>) {
  await (await get(...args)).arrayBuffer();
  await new Promise((resolve) => setTimeout(resolve, 100));
  return get(...args);
}

test('a repeat request is a HIT with no D1 query, whatever the parameter order and tracking tags', async () => {
  const first = await repeat('/search?q=foster&kind=snf');
  expect(first.headers.get('x-fcc-cache')).toBe('HIT');

  const prepare = vi.spyOn(env.PAGES, 'prepare');
  const hit = await get('/search?utm_source=x&kind=snf&q=foster');
  expect(hit.headers.get('x-fcc-cache')).toBe('HIT');
  expect(await hit.text()).toBe('<p>page</p>');
  expect(hit.headers.get('content-security-policy')).toContain("default-src 'self'");
  expect(prepare).not.toHaveBeenCalled();

  expect((await get('/search?q=other&kind=snf')).headers.get('x-fcc-cache')).toBe('MISS');
  expect(prepare).toHaveBeenCalledOnce();
});

test('a new CACHE_VERSION starts an empty cache', async () => {
  expect((await repeat('/facility/versioned')).headers.get('x-fcc-cache')).toBe('HIT');
  const old = env.CACHE_VERSION;
  env.CACHE_VERSION = 'next';
  try {
    expect((await get('/facility/versioned')).headers.get('x-fcc-cache')).toBe('MISS');
  } finally {
    env.CACHE_VERSION = old;
  }
});

test('a facility page has one cache entry, so a purge leaves no copy under another query', async () => {
  expect((await repeat('/facility/one?x=1')).headers.get('x-fcc-cache')).toBe('HIT');
  expect((await get('/facility/one')).headers.get('x-fcc-cache')).toBe('HIT');
});

test('the .html names Astro also answers to redirect to the one real URL', async () => {
  for (const [path, clean] of [
    ['/share/verified.html?t=1', '/share/verified?t=1'],
    ['/facility/one/index.html', '/facility/one'],
    ['/index.html', '/'],
  ] as const) {
    const response = await get(path);
    expect(response.status, path).toBe(308);
    expect(response.headers.get('location'), path).toBe(`https://cache.test${clean}`);
  }
});

test('a ready-gzipped body comes back from the cache as it was, not gzipped twice', async () => {
  const bytes = new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2, 3]);
  const gzipped = () => new Response(bytes, { headers: { 'Content-Encoding': 'gzip' }, encodeBody: 'manual' } as ResponseInit);
  const hit = await repeat('/data/index/gzip.json', gzipped);
  expect(hit.headers.get('x-fcc-cache')).toBe('HIT');
  expect(hit.headers.get('content-encoding')).toBe('gzip');
  expect(new Uint8Array(await hit.arrayBuffer())).toEqual(bytes);
});

test('private paths are never cached', async () => {
  vi.spyOn(access, 'hasAccess').mockResolvedValue(true);
  for (const path of ['/api/places', '/admin', '/admin/reports', '/share/verified', '/plan/saved/abc', '/facility-reply/tok']) {
    const response = await repeat(path);
    expect(response.status, path).toBe(200);
    expect(response.headers.get('x-fcc-cache'), path).toBeNull();
    expect(response.headers.get('cache-control'), path).toBe('no-store');
  }
});

test('an encoded path cannot store one page under the address of another', async () => {
  // Astro runs the route for the decoded path, but its url has the "\.." resolved.
  const attack = '/facility-reply/%255C..%255C..%255Cfacility%255Cfoo';
  const expired = () => html({ headers: { 'x-page': 'expired link' } });
  for (const route of ['/facility-reply/[token]', '/places/[state]/[city]']) {
    const response = await repeat(attack, expired, [], { path: '/facility/foo', route });
    expect(response.headers.get('x-fcc-cache'), route).toBeNull();
  }
  // The same for a private route whose path looks public.
  const response = await repeat('/facility/foo', expired, [], { path: '/facility/foo', route: '/facility-reply/[token]' });
  expect(response.headers.get('x-fcc-cache')).toBeNull();

  const victim = await get('/facility/foo');
  expect(victim.headers.get('x-fcc-cache')).toBe('MISS');
  expect(victim.headers.get('x-page')).toBeNull();
});

test('errors, pages that set a cookie and no-store pages are not cached', async () => {
  const cases: Parameters<typeof get>[] = [
    ['/facility/missing', () => html({ status: 404 })],
    ['/facility/cookie-header', () => html({ headers: { 'Set-Cookie': 'a=b' } })],
    ['/facility/astro-cookie', html, ['a=b']],
    ['/healthz', () => html({ headers: { 'Cache-Control': 'no-store' } })],
  ];
  for (const args of cases) expect((await repeat(...args)).headers.get('x-fcc-cache'), args[0]).toBeNull();
});

test('a search that found nothing is not stored, one that found a place is', async () => {
  // What search.astro sends when it has no homes to show.
  const nothing = () => html({ headers: { 'Cache-Control': 'no-store' } });
  const missed = await repeat('/search?q=san+jose', nothing);
  expect(missed.headers.get('x-fcc-cache')).toBeNull();
  expect(missed.headers.get('cache-control')).toBe('no-store');
  // Once the place is published, the same address shows it, and that is kept.
  expect((await get('/search?q=san+jose')).headers.get('x-fcc-cache')).toBe('MISS');
  expect((await repeat('/search?q=san+jose')).headers.get('x-fcc-cache')).toBe('HIT');
});

test('pages are kept for 1, 6 or 24 hours', async () => {
  for (const [path, seconds] of [
    ['/facility/ttl', 3600],
    ['/places/ca/foster-city', 21600],
    ['/sitemaps/static.xml', 86400],
    ['/data/index/ca-san-mateo.json', 86400],
  ] as const) {
    expect((await get(path)).headers.get('cache-control'), path).toBe(`public, max-age=0, s-maxage=${seconds}`);
  }
});

test('search and city pages are kept for 1 hour on workers.dev and 6 on the domain', async () => {
  const old = env.SITE_URL;
  try {
    for (const [site, seconds] of [
      ['https://www.example.workers.dev', 3600],
      ['https://familycarecheck.com', 21600],
    ] as const) {
      env.SITE_URL = site;
      for (const path of [`/search?q=${seconds}`, `/places/ca/ttl-${seconds}`]) {
        const response = await get(path);
        expect(response.headers.get('cache-control'), site + path).toBe(`public, max-age=0, s-maxage=${seconds}`);
      }
    }
  } finally {
    env.SITE_URL = old;
  }
});
