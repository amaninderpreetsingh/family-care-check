import { afterEach, expect, test, vi } from 'vitest';
import { judge, plan, project, readEvents } from '../../../scripts/cpu-probe.mjs';
import { get, smoke } from '../../../scripts/prod-smoke.mjs';

// Nothing here connects anywhere: fetch is always a fake.
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('only GET and HEAD, only the live host, and redirects are not followed', async () => {
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => new Response('ok'));
  vi.stubGlobal('fetch', fetch);
  await expect(get('/api/share', { method: 'POST' })).rejects.toThrow('Refused POST');
  for (const url of ['http://127.0.0.1:4321/', '//example.com/', 'http://familycarecheck.com/', 'https://familycarecheck.com.example.com/']) {
    await expect(get(url)).rejects.toThrow('Refused http');
  }
  expect(fetch).not.toHaveBeenCalled();
  await get('/', { method: 'HEAD' });
  expect(fetch.mock.calls[0]![1]).toMatchObject({ method: 'HEAD', redirect: 'manual' });
});

test('the smoke check passes for INDEXING=facilities and fails for off and all', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const site = 'https://familycarecheck.com';
  const index = (...names: string[]) => names.map((n) => `<sitemap><loc>${site}/sitemaps/${n}.xml</loc></sitemap>`).join('');
  const serve = (pages: Record<string, string>) =>
    vi.stubGlobal('fetch', async (url: URL) => new Response(pages[url.pathname] ?? '<h1>Atria</h1> Data as of 3 December 2026'));
  const open = `User-agent: *\nDisallow: /api/\n\nSitemap: ${site}/sitemap-index.xml\n`;

  serve({ '/robots.txt': open, '/sitemap-index.xml': index('rcfe-1', 'snf-ca-1', 'places-1') });
  expect(await smoke()).toBe(true);
  serve({ '/robots.txt': 'User-agent: *\nDisallow: /\n', '/sitemap-index.xml': index('rcfe-1', 'snf-ca-1') });
  expect(await smoke()).toBe(false);
  serve({ '/robots.txt': open, '/sitemap-index.xml': index('static', 'rcfe-1', 'snf-ca-1') });
  expect(await smoke()).toBe(false);
});

test('reads tail events printed over several lines or on one', async () => {
  const event = { outcome: 'ok', cpuTime: 4, event: { request: { headers: { 'x-fcc-probe-n': '1' } } } };
  const lines = ['A warning', ...JSON.stringify(event, null, 2).split('\n'), JSON.stringify({ ...event, cpuTime: 5 })];
  const times = [];
  for await (const { cpuTime } of readEvents(lines)) times.push(cpuTime);
  expect(times).toEqual([4, 5]);
});

test('one slow page, a stopped request or a missing CPU time fails the probe', () => {
  const requests = plan(Array.from({ length: 40 }, (_, n) => `/facility/${n}`), 'run');
  expect(requests).toHaveLength(200);

  const seen = new Set();
  const good = requests.map(({ route, path }) => {
    const cache = seen.has(path) ? 'HIT' : 'MISS';
    seen.add(path);
    return { route, status: 200, cache, outcome: 'ok', cpu: 3 as number | undefined };
  });
  expect(judge(good).problems).toEqual([]);

  const slow = good.map((r) => (r.route === '/sitemaps/guides.xml' ? { ...r, cpu: 10 } : r));
  expect(judge(slow).problems).toEqual(['/sitemaps/guides.xml (uncached): p95 CPU is 10 ms. It must be under 10.']);
  expect(judge(good.with(0, { ...good[0]!, status: 503, outcome: 'exceededCpu' })).problems).toHaveLength(1);
  expect(judge(good.with(0, { ...good[0]!, cpu: undefined })).problems).toHaveLength(1);
});

test('counts every request of a search in the daily total', () => {
  // A visit is 2 searches of 5 requests (page, chunk, 3 neighbors) and 10 others.
  expect(project({ visits: 2000, pages: 10_000, neighbors: 3 })).toEqual({ perSearch: 5, daily: 50_000, maxVisits: 3500 });
});
