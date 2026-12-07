import type { APIContext, APIRoute } from 'astro';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { SITEMAP_SIZE } from '../../../src/lib/db/pages';
import { env } from '../../../src/lib/env';
import { withSecurityHeaders } from '../../../src/lib/http/headers';
import { STATIC_ROUTES } from '../../../src/lib/seo/static-routes';
import { GET as robots } from '../../../src/pages/robots.txt';
import { GET as index } from '../../../src/pages/sitemap-index.xml';
import { GET as child } from '../../../src/pages/sitemaps/[name].xml';

vi.mock('astro:content', () => ({
  getCollection: async () => [{ id: 'paying-for-care', data: { last_reviewed: '2026-12-01' } }],
}));

const get = async (route: APIRoute, name?: string) => route({ params: { name } } as unknown as APIContext);
const text = async (route: APIRoute, name?: string) => (await get(route, name)).text();
const locs = (xml: string) => [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1]!.replace(env.SITE_URL, ''));

/** Adds n facilities named {prefix}-1, {prefix}-2 and so on. */
const add = (prefix: string, n: number, kind: string, scope: string, robots = 'index') =>
  env.PAGES.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
     INSERT INTO facility_pages (slug, facility_id, kind, scope, state, status, robots, name, city, data_changed_at, hash, card, model)
     SELECT ?1 || '-' || i, 'f', ?3, ?4, 'ca', 'open', ?5, 'x', 'x', '2026-12-03T00:00:00Z', 'h', '{}', x'00' FROM n`,
  )
    .bind(prefix, n, kind, scope, robots)
    .run();

beforeAll(async () => {
  await add('home', SITEMAP_SIZE + 1, 'rcfe', 'ca_full');
  await add('hidden', 1, 'rcfe', 'ca_full', 'noindex');
  await add('oaks', SITEMAP_SIZE + 1, 'snf', 'ca_full');
  await add('reno', 1, 'snf', 'us_cms', 'noindex');
  await env.PAGES.prepare(
    `INSERT INTO city_pages VALUES ('ca/foster-city', 'ca', 'foster-city', 'x', 'x', 1, 'index', '2026-12-02T00:00:00Z', 'h', x'00'),
      ('ca/tiny', 'ca', 'tiny', 'x', 'x', 0, 'noindex', '2026-12-02T00:00:00Z', 'h', x'00')`,
  ).run();
});

const { INDEXING } = env;
afterEach(() => {
  env.INDEXING = INDEXING;
});

test('robots.txt blocks the whole site until indexing is on, then only the private parts', async () => {
  env.INDEXING = 'off';
  expect(await text(robots)).toBe('User-agent: *\nDisallow: /\n');

  env.INDEXING = 'facilities';
  expect((await text(robots)).trim().split('\n')).toEqual([
    'User-agent: *',
    'Disallow: /api/',
    'Disallow: /admin',
    'Disallow: /share/',
    'Disallow: /plan/',
    'Disallow: /compare',
    'Disallow: /search',
    'Disallow: /styleguide',
    '',
    `Sitemap: ${env.SITE_URL}/sitemap-index.xml`,
  ]);
});

test('the index lists every file that has pages, and only records in the soft launch', async () => {
  const records = ['/sitemaps/rcfe-1.xml', '/sitemaps/rcfe-2.xml', '/sitemaps/snf-ca-1.xml', '/sitemaps/snf-ca-2.xml', '/sitemaps/places-1.xml'];
  env.INDEXING = 'all';
  expect(locs(await text(index))).toEqual(['/sitemaps/static.xml', '/sitemaps/guides.xml', ...records]);
  env.INDEXING = 'facilities';
  expect(locs(await text(index))).toEqual(records);
});

test('record files split at the size limit, date each page by its data and leave out noindex pages', async () => {
  expect(SITEMAP_SIZE).toBeLessThanOrEqual(50_000);
  const pages = [...locs(await text(child, 'rcfe-1')), ...locs(await text(child, 'rcfe-2'))];
  expect(new Set(pages).size).toBe(SITEMAP_SIZE + 1);
  expect(pages).not.toContain('/facility/hidden-1');

  // California has more nursing homes than fit in one file.
  const oaks = [...locs(await text(child, 'snf-ca-1')), ...locs(await text(child, 'snf-ca-2'))];
  expect(new Set(oaks).size).toBe(SITEMAP_SIZE + 1);
  expect(await text(child, 'snf-ca-1')).toContain(
    `<url><loc>${env.SITE_URL}/facility/oaks-1</loc><lastmod>2026-12-03T00:00:00Z</lastmod></url>`,
  );
  expect(locs(await text(child, 'places-1'))).toEqual(['/places/ca/foster-city']);
});

test('guides and fixed pages are listed, and none of them is blocked or noindex', async () => {
  expect(await text(child, 'guides')).toContain('/guides/paying-for-care</loc><lastmod>2026-12-01</lastmod>');
  expect(locs(await text(child, 'static'))).toEqual([...STATIC_ROUTES]);

  env.INDEXING = 'all';
  const blocked = [...(await text(robots)).matchAll(/Disallow: (.+)/g)].map((m) => m[1]!);
  for (const path of STATIC_ROUTES) {
    expect(blocked.filter((prefix) => path.startsWith(prefix)), path).toEqual([]);
    expect(withSecurityHeaders(new Response(), path).headers.get('X-Robots-Tag'), path).toBeNull();
  }
});

test('a file that does not exist is a 404', async () => {
  for (const name of ['rcfe-3', 'rcfe-0', 'rcfe', 'snf-ca', 'snf-us-1', 'rcfe-99999999999999999999', 'nope']) {
    expect((await get(child, name)).status, name).toBe(404);
  }
});
