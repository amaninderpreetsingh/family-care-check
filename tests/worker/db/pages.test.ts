import Ajv from 'ajv';
import { beforeAll, beforeEach, expect, test, vi } from 'vitest';
import schema from '../../../contracts/pages.schema.json';
import * as pages from '../../../src/lib/db/pages';
import { env } from '../../../src/lib/env';
import type { CityPage, FacilityPage, PlaceLookup, SearchChunk, SearchIndexEntry, Source } from '../../../src/lib/models/pages';

const ajv = new Ajv({ allowUnionTypes: true }).addSchema(schema, 'pages');
const errors = (definition: string, data: unknown) => {
  const validate = ajv.getSchema(`pages#/definitions/${definition}`)!;
  return validate(data) ? [] : validate.errors!.map((e) => `${e.instancePath} ${e.message}`);
};

const one = { source_id: 'cms', as_of: '2026-11-01' };
const many = { source_ids: ['cms'], as_of: '2026-11-01' };
const source = (id: string): Source => ({
  id, name: id, url: 'https://example.org', as_of: '2026-11-01', agency_date: '2026-11-01',
  fetched_at: '2026-12-03T00:00:00Z', expected_days: 45,
});

const card: SearchIndexEntry = {
  slug: 'oak-home-redwood-city-ca', name: "Oak's Home", kind: 'snf', scope: 'ca_full', lat: 37.4, lng: -122.2,
  city: 'Redwood City', zip: '94062', county: 'San Mateo', capacity: 38, quality: null, stars: 5,
  headline: 'Resident harmed (Aug 2023)', headline_kind: 'serious', type_line: 'Nursing home, 38 beds',
  flags: { memory: null, hospice: null, non_ambulatory: null, medicare: true, medicaid: true, alw: null },
};

const facility: FacilityPage = {
  v: 1, slug: card.slug, facility_id: 'f1', kind: 'snf', scope: 'ca_full', state: 'ca', status: 'open', robots: 'index',
  data_changed_at: '2026-12-03T00:00:00Z', name: card.name, type_line: card.type_line,
  address: { street: '1 Oak St', city: 'Redwood City', zip: '94062', county: 'San Mateo', lat: 37.4, lng: -122.2 },
  phone: null, capacity: 38, small_home: false, identity: one,
  ids: { ccn: '555555', facid: null, hcai: null, cdss_license: null, google_place_id: null },
  certs: { medicare: true, medicaid: true, alw: null, ...one }, care: null, license: null, owner_change: null, closed_on: null, card,
  score: { status: 'not_scored', quality: null, reasons: [], ...many },
  stars: { overall: 5, inspection: 5, staffing: 4, qm: 4, ...one },
  bottom_line: { text: 'A small home.', ...many },
  facts: ['Size', 'Pays with', 'Listed charge', 'Last inspection'].map((label) => ({ label, value: 'x', note: null, ...one })),
  know: [1, 2, 3].map(() => ({ lead: 'A resident was harmed.', text: null, anchor: 'r-inspect' as const, question: 'What changed?', ...many })),
  questions_more: [], call_first: [],
  tiles: [{
    id: 'inspections', title: 'Inspections', number: '1', number_label: 'resident harmed', verdict: 'Harm found.',
    badge: { tone: 'serious', text: 'Serious problem' }, details: null, miss: { text: 'Dropped from current data.', ...one }, chart: null, ...many,
  }],
  record: {
    inspections: [{
      id: 'i1', date: '2023-08-01', type: 'federal', complaint: true, note: null, source_id: 'cms_archive', as_of: '2024-06-26',
      findings: [{
        id: 'i1-F689', check: 'passed', plain: 'A resident fell.', quotes: [{ text: 'fell', sentence_id: 's1' }],
        source_sentences: [{ id: 's1', text: 'The resident fell.' }], tag: 'F689', tag_text: 'Accidents and supervision',
        severity: 'G', source_url: 'https://example.org', in_current_source: false,
      }],
    }],
    fines: [], complaints: { available: false, url: null, note: 'Not available here yet.', items: [] },
    staffing: null, rehab: null, money: null, owners: [], rcfe_reports: [], citations: null,
  },
  cost: { kind: 'not_public', listed_charge: null, county_range: null, ask_items: ['a', 'b', 'c', 'd', 'e'] },
  cant_tell: [{ lead: 'Whether a bed is open today.', text: null }], faq: [], nearby: [],
  concern: { regulator: 'cdph', complaint_url: 'https://example.org', county: 'San Mateo' },
  sources: [source('cms'), source('cms_archive')],
  coverage: [{ source: 'cms', since: '2023-10-27', note: null }, { source: 'cms_archive', since: '2023-08-01', note: null }],
};

const chunk: SearchChunk = {
  v: 1, key: 'ca-san-mateo', state: 'ca', county: 'San Mateo', neighbors: ['ca-santa-clara'], items: [card], sources: [source('cms')],
};
const city: CityPage = {
  v: 1, state: 'ca', slug: 'redwood-city', name: 'Redwood City', county: 'San Mateo', lat: 37.4, lng: -122.2, robots: 'index',
  data_changed_at: '2026-12-03T00:00:00Z', chunk_key: 'ca-san-mateo', facility_count: 1, items: [card], faq: [], sources: [source('cms')],
};
const place = (key: string, norm: string, state: string, facility_count: number): PlaceLookup => ({
  key, kind: key.startsWith('zip') ? 'zip' : 'city', norm, label: `${norm}, ${state}`, city: norm, city_slug: null, state,
  county: 'x', lat: 37, lng: -122, chunk_key: 'ca-san-mateo', facility_count,
});

const gzip = (value: unknown) =>
  new Response(new Response(JSON.stringify(value)).body!.pipeThrough(new CompressionStream('gzip'))).arrayBuffer();

const run = (sql: string, ...values: unknown[]) => env.PAGES.prepare(sql).bind(...values).run();

/** What the ETL does: insert, or update on the slug. */
const publish = async (page: FacilityPage) =>
  run(
    `INSERT INTO facility_pages (slug, facility_id, kind, scope, state, status, robots, name, city, data_changed_at, hash, card, model)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'h', ?, ?) ON CONFLICT (slug) DO UPDATE SET name = excluded.name, model = excluded.model`,
    page.slug, page.facility_id, page.kind, page.scope, page.state, page.status, page.robots, page.name, page.address.city,
    page.data_changed_at, JSON.stringify(page.card), await gzip(page),
  );

beforeAll(async () => {
  await publish(facility);
  await publish({ ...facility, slug: 'elm-home-reno-nv', scope: 'us_cms', state: 'nv', robots: 'noindex', name: 'Elm Home' });
  await run("INSERT INTO facility_aliases VALUES ('old-oak', ?, 'h')", facility.slug);
  await run("INSERT INTO search_chunks VALUES (?, 'h', ?)", chunk.key, await gzip(chunk));
  await run(
    "INSERT INTO city_pages VALUES ('ca/redwood-city', 'ca', 'redwood-city', 'Redwood City', 'San Mateo', 1, 'index', ?, 'h', ?)",
    city.data_changed_at, await gzip(city),
  );
  for (const p of [
    place('zip:94404', '94404', 'ca', 11), place('city:ca:foster-city', 'foster city', 'ca', 6),
    place('city:mi:foster-city', 'foster city', 'mi', 90), place('city:nv:reno', 'reno', 'nv', 9),
    place('city:ca:durham', 'durham', 'ca', 0), place('city:nc:durham', 'durham', 'nc', 11),
  ]) {
    await run(`INSERT INTO places_lookup VALUES (${'?, '.repeat(12)}'h')`, ...Object.values({
      key: p.key, kind: p.kind, norm: p.norm, label: p.label, city: p.city, city_slug: p.city_slug, state: p.state,
      county: p.county, lat: p.lat, lng: p.lng, chunk_key: p.chunk_key, facility_count: p.facility_count,
    }));
  }
  await run(
    "INSERT INTO source_freshness VALUES ('cms', 'Medicare', 'https://example.org', 45, '2026-11-01', NULL, '2026-12-03T00:00:00Z', 'ok', NULL)",
  );
  await run("INSERT INTO meta VALUES ('data_version', '1')");
});

let queries: { mock: { calls: unknown[] } };
beforeEach(() => {
  queries = vi.spyOn(env.PAGES, 'prepare');
  return () => vi.restoreAllMocks();
});
/** Runs a getter and checks that it took one D1 query. */
const once = async <T>(result: Promise<T>): Promise<T> => {
  const before = queries.mock.calls.length; // the getter has already prepared its query
  const value = await result;
  expect([before, queries.mock.calls.length]).toEqual([1, 1]);
  vi.mocked(env.PAGES.prepare).mockClear();
  return value;
};

test('the migration creates every table', async () => {
  const { results } = await env.PAGES.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
  expect(results.map((r) => r.name)).toEqual(
    expect.arrayContaining([
      'facility_pages', 'facility_aliases', 'search_chunks', 'city_pages', 'places_lookup', 'facility_names_fts',
      'source_freshness', 'spot_check_items', 'meta',
    ]),
  );
});

test('getters return decoded, schema-valid models with one query each', async () => {
  const found = await once(pages.getFacilityBySlug(facility.slug));
  expect(found).toEqual({ found: 'page', page: facility });
  expect(errors('FacilityPage', facility)).toEqual([]);
  expect(await once(pages.getFacilityBySlug('old-oak'))).toEqual({ found: 'alias', slug: facility.slug });
  expect(await once(pages.getFacilityBySlug('nope'))).toBeNull();

  const cards = await once(pages.getFacilitiesBySlugs(['nope', facility.slug]));
  expect(cards).toEqual([card]);
  expect(errors('SearchIndexEntry', cards[0])).toEqual([]);

  const gotChunk = await once(pages.getSearchChunk('ca-san-mateo'));
  expect(gotChunk).toEqual(chunk);
  expect(errors('SearchChunk', gotChunk)).toEqual([]);

  const gotCity = await once(pages.getCityPage('ca', 'redwood-city'));
  expect(gotCity).toEqual(city);
  expect(errors('CityPage', gotCity)).toEqual([]);
  expect(await once(pages.listCities('ca'))).toEqual([
    { slug: 'redwood-city', name: 'Redwood City', county: 'San Mateo', facility_count: 1 },
  ]);

  const freshness = await once(pages.getFreshness());
  expect(freshness).toHaveLength(1);
  expect(errors('SourceFreshness', freshness[0])).toEqual([]);
  expect(await once(pages.getMeta())).toEqual({ data_version: '1' });
});

test('the sitemap lists only indexable pages', async () => {
  expect(await once(pages.listSitemap('snf-ca'))).toEqual([
    { path: `/facility/${facility.slug}`, data_changed_at: facility.data_changed_at },
  ]);
  expect(await once(pages.listSitemap('places'))).toEqual([
    { path: '/places/ca/redwood-city', data_changed_at: city.data_changed_at },
  ]);
  expect(await once(pages.countSitemap())).toEqual({ rcfe: 0, 'snf-ca': 1, 'snf-us': 0, places: 1 });
});

test('places resolve by ZIP, city and state, California first', async () => {
  const resolved = await once(pages.resolvePlace('Foster City'));
  expect(resolved?.key).toBe('city:ca:foster-city');
  expect(errors('PlaceLookup', resolved)).toEqual([]);
  expect((await once(pages.resolvePlace('Foster City, MI')))?.key).toBe('city:mi:foster-city');
  expect((await once(pages.resolvePlace('Reno, NV')))?.key).toBe('city:nv:reno');
  expect((await once(pages.resolvePlace('Foster City, California 94404')))?.key).toBe('zip:94404');
  expect((await once(pages.suggestPlaces('fost'))).map((p) => p.key)).toEqual(['city:ca:foster-city', 'city:mi:foster-city']);
  // A California town without homes: only when they say California, or pick it.
  expect((await once(pages.resolvePlace('Durham')))?.key).toBe('city:nc:durham');
  expect((await once(pages.resolvePlace('Durham, CA')))?.key).toBe('city:ca:durham');
  expect((await once(pages.suggestPlaces('durh'))).map((p) => p.key)).toEqual(['city:ca:durham', 'city:nc:durham']);
});

test('name search ignores apostrophes and FTS operators, and follows a rename', async () => {
  const slugs = async (q: string, match?: 'any') => (await once(pages.searchFacilityNames(q, { match }))).map((m) => m.slug);
  for (const q of ['oaks', "Oak's ho", 'OAK’S redwood']) expect(await slugs(q)).toEqual([facility.slug]);
  expect(await slugs('oaks NOT "home')).toEqual([]);
  expect(await slugs('oaks rehab', 'any')).toEqual([facility.slug]);

  await publish({ ...facility, slug: 'elm-home-reno-nv', name: 'Birch‘s House' });
  vi.mocked(env.PAGES.prepare).mockClear();
  expect(await slugs('birch‘s')).toEqual(['elm-home-reno-nv']);
  expect(await slugs('elm')).toEqual([]);
});

type Loose = Record<string, unknown>;
interface Spoilable {
  facts: Loose[];
  bottom_line: Loose;
  sources: unknown[];
  coverage: unknown[];
  record: { inspections: { findings: Loose[] }[] };
}

// C6, plus the rule that text which failed a check is never published.
test.each<[string, (page: Spoilable) => void, string]>([
  ['a fact without a source', (p) => delete p.facts[0]!.source_id, '/facts/0'],
  ['a fact without a date', (p) => delete p.facts[0]!.as_of, '/facts/0'],
  ['a sentence with no sources', (p) => (p.bottom_line.source_ids = []), '/bottom_line/source_ids'],
  ['a record source without a coverage window', (p) => p.coverage.pop(), '/coverage'],
  ['a record source missing from sources', (p) => p.sources.pop(), '/sources'],
  ['AI text that failed its check', (p) => (p.record.inspections[0]!.findings[0]!.check = 'failed'), '/record/inspections/0/findings/0/plain'],
])('the schema rejects %s', (_name, spoil, path) => {
  const page = structuredClone(facility);
  spoil(page as unknown as Spoilable);
  expect(errors('FacilityPage', page).join('\n')).toContain(path);
});
