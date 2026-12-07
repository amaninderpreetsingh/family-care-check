import type { APIRoute } from 'astro';
import { beforeAll, expect, test } from 'vitest';
import { env } from '../../../src/lib/env';
import type { SearchIndexEntry } from '../../../src/lib/models/pages';
import { milesBetween } from '../../../src/lib/search/geo';
import { GET as facilities } from '../../../src/pages/api/facilities';
import { GET as suggest } from '../../../src/pages/api/places/suggest';
import { GET as resolve } from '../../../src/pages/api/search/resolve';
import { GET as chunk } from '../../../src/pages/data/index/[key].json';

const call = async (route: APIRoute, path: string, params = {}) =>
  (await route({ url: new URL(path, 'https://example.org'), params } as Parameters<APIRoute>[0])) as Response;
const json = async <T>(response: Promise<Response>) => (await (await response).json()) as T;
const resolved = (q: string) => json<Record<string, unknown>>(call(resolve, `/api/search/resolve?q=${encodeURIComponent(q)}`));
const suggested = async (q: string) =>
  (await json<{ items: unknown[] }>(call(suggest, `/api/places/suggest?q=${encodeURIComponent(q)}`))).items;

const card = (i: number): SearchIndexEntry => ({
  slug: `home-${i}-los-angeles-ca`, name: `Home ${i}`, kind: 'rcfe', scope: 'ca_full',
  lat: 33.7 + ((i * 7919) % 9973) / 14000, lng: -118.6 + ((i * 6007) % 9967) / 14000,
  city: 'Los Angeles', zip: String(90001 + ((i * 31) % 899)), county: 'Los Angeles', capacity: 6 + (i % 150), quality: i % 101, stars: null,
  headline: `${i % 13} citations in ${i % 29} state reports since 2021`, headline_kind: 'caution',
  type_line: `Assisted living, licensed for ${6 + (i % 150)}`,
  flags: { memory: i % 2 === 0, hospice: i % 3 === 0, non_ambulatory: null, medicare: null, medicaid: null, alw: i % 5 === 0 },
});

beforeAll(async () => {
  const facility = (slug: string, name: string, city: string, state: string) =>
    env.PAGES.prepare(
      `INSERT INTO facility_pages (slug, facility_id, kind, scope, state, status, robots, name, city, data_changed_at, hash, card, model)
       VALUES (?1, ?1, 'snf', 'ca_full', ?4, 'open', 'index', ?2, ?3, '2026-12-03T00:00:00Z', 'h', ?5, x'00')`,
    ).bind(slug, name, city, state, JSON.stringify({ ...card(0), slug }));
  const place = (key: string, norm: string, label: string, slug: string | null, state: string, county: string, lat: number, lng: number) =>
    env.PAGES.prepare("INSERT INTO places_lookup VALUES (?1, ?2, ?3, ?4, 'x', ?5, ?6, ?7, ?8, ?9, 'chunk', 1, 'h')")
      .bind(key, key.split(':')[0], norm, label, slug, state, county, lat, lng);
  await env.PAGES.batch([
    facility('devonshire-oaks', 'Devonshire Oaks Nursing Center', 'Redwood City', 'ca'),
    ...Array.from({ length: 25 }, (_, i) => facility(`home-${i}`, `Home ${i}`, 'Foster City', 'ca')),
    place('zip:94404', '94404', '94404 (Foster City)', null, 'ca', 'San Mateo', 37.5561, -122.2706),
    place('city:ca:foster-city', 'foster city', 'Foster City, CA', 'foster-city', 'ca', 'San Mateo', 37.5585, -122.2711),
    place('city:nv:reno', 'reno', 'Reno, NV', null, 'nv', 'Washoe', 39.5296, -119.8138),
    place('city:dc:washington', 'washington', 'Washington, DC', null, 'dc', 'District of Columbia', 38.9072, -77.0369),
    place('city:mo:nevada', 'nevada', 'Nevada, MO', null, 'mo', 'Vernon', 37.8392, -94.3547),
    place('city:ny:port-washington', 'port washington', 'Port Washington, NY', null, 'ny', 'Nassau', 40.8257, -73.6982),
  ]);
});

test('a ZIP code gives its centre, and a city gives the city', async () => {
  const zip = await resolved('94404');
  expect(zip).toMatchObject({ kind: 'zip', lat: 37.5561, lng: -122.2706, county: 'San Mateo', state: 'ca' });
  expect(zip).not.toHaveProperty('outside_ca');
  for (const q of ['Foster City', 'Foster City, CA', 'foster city california', 'Foster City, CA 94497']) {
    expect(await resolved(q), q).toMatchObject({ kind: 'city', label: 'Foster City, CA', lat: 37.5585, county: 'San Mateo' });
  }
});

test('a facility name gives facility suggestions', async () => {
  const devonshire = { kind: 'facility', label: 'Devonshire Oaks Nursing Center, Redwood City, CA', href: '/facility/devonshire-oaks' };
  for (const q of ['Devonshire', 'Devonshire Oaks, Redwood City, CA']) {
    expect(await resolved(q), q).toMatchObject({ kind: 'facility', items: [devonshire] });
  }
  expect(await suggested('devonsh')).toEqual([devonshire]);
});

test('outside California gives nursing homes only and the Eldercare Locator', async () => {
  const outside = { outside_ca: true, facility_kinds: ['snf'], help_line: { name: 'Eldercare Locator', label: '1-800-677-1116' } };
  for (const q of ['Reno, NV', 'reno nevada', 'Reno, Nevada 89599']) {
    expect(await resolved(q), q).toMatchObject({ kind: 'city', label: 'Reno, NV', state: 'nv', state_name: 'Nevada', lat: 39.5296, ...outside });
  }
  expect(await resolved('Washington, D.C.')).toMatchObject({ kind: 'city', state: 'dc', ...outside });
  expect(await resolved('Port Washington')).toMatchObject({ kind: 'city', state: 'ny', ...outside });
  // Places we have no row for still get the right state, never a California one.
  for (const [q, state] of [['Nevada', 'nv'], ['89501', 'nv'], ['10001', 'ny'], ['Foster City 89501', 'nv'], ['Foster City, MI', 'mi'], ['Elkins, West Virginia', 'wv']]) {
    expect(await resolved(q!), q).toMatchObject({ kind: 'state', state, lat: null, ...outside });
  }
});

test('no match is an answer, not an error', async () => {
  for (const q of ['', 'x', '94999', 'help me', 'nursing and rehab', '"* OR (']) {
    expect(await resolved(q), q).toMatchObject({ kind: 'none', lat: null, state: null });
  }
});

test('suggestions link to pages on this site and follow a half-typed state', async () => {
  const city = { kind: 'city', label: 'Foster City, CA', href: '/places/ca/foster-city' };
  expect((await suggested('foster c'))[0]).toEqual(city);
  expect((await suggested('Foster City, C'))[0]).toEqual(city);
  expect(await suggested('foster city, m')).toEqual([]);
  expect(await suggested('944')).toEqual([{ kind: 'zip', label: '94404 (Foster City)', href: '/search?q=94404' }]);
  expect(await suggested('Reno, NV')).toEqual([{ kind: 'city', label: 'Reno, NV', href: '/search?q=Reno%2C%20NV' }]);
});

test('/api/facilities returns at most 20 cards', async () => {
  const slugs = Array.from({ length: 25 }, (_, i) => `home-${i}`);
  const { items } = await json<{ items: SearchIndexEntry[] }>(call(facilities, `/api/facilities?slugs=${slugs.join()}`));
  expect(items.map((item) => item.slug)).toEqual(slugs.slice(0, 20));
});

test('a chunk the size of Los Angeles County is cacheable and at most 400 KB gzipped', async () => {
  const text = JSON.stringify({ v: 1, key: 'ca-los-angeles', items: Array.from({ length: 2500 }, (_, i) => card(i)) });
  const gzip = await new Response(new Response(text).body!.pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  await env.PAGES.prepare("INSERT INTO search_chunks VALUES ('ca-los-angeles', 'h', ?)").bind(gzip).run();

  const response = await call(chunk, '/data/index/ca-los-angeles.json', { key: 'ca-los-angeles' });
  expect(response.headers.get('Cache-Control')).toBe('public, max-age=0, s-maxage=86400');
  expect(response.headers.get('Content-Encoding')).toBe('gzip');
  const sent = await response.arrayBuffer();
  expect(sent.byteLength).toBeLessThanOrEqual(400 * 1024);
  expect(await new Response(new Response(sent).body!.pipeThrough(new DecompressionStream('gzip'))).text()).toBe(text);

  expect((await call(chunk, '/data/index/nope.json', { key: 'nope' })).status).toBe(404);
});

// WGS84 ellipsoid distances (Vincenty) from Foster City.
test.each([
  ['Redwood City', 37.4852, -122.2364, 5.402],
  ['San Francisco', 37.7749, -122.4194, 16.995],
  ['San Jose', 37.3382, -121.8863, 26.047],
])('the distance to %s is within 0.1 mile', (_city, lat, lng, miles) => {
  expect(Math.abs(milesBetween(37.5585, -122.2711, lat, lng) - miles)).toBeLessThan(0.1);
});
