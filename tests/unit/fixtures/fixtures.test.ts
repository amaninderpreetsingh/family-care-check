// The seed data: real public records, so facts are checked against the agencies' own numbers.
import { globSync, readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { expect, test } from 'vitest';
import schema from '../../../contracts/pages.schema.json';
import type { CityPage, FacilityPage, PlaceLookup, SearchChunk, SourceFreshness } from '../../../src/lib/models/pages';

const ajv = new Ajv({ allowUnionTypes: true }).addSchema(schema, 'pages');
const errors = (definition: string, data: unknown) => {
  const validate = ajv.getSchema(`pages#/definitions/${definition}`)!;
  return validate(data) ? [] : validate.errors!.map((e) => `${e.instancePath} ${e.message}`);
};
const read = <T>(file: string) => JSON.parse(readFileSync(`fixtures/pages/${file}.json`, 'utf8')) as T;
const readAll = <T>(dir: string) =>
  globSync(`fixtures/pages/${dir}/*.json`).map((f) => JSON.parse(readFileSync(f, 'utf8')) as T);

const facilities = readAll<FacilityPage>('facilities');
const facility = (name: string) => read<FacilityPage>(`facilities/${name}`);
const chunks = readAll<SearchChunk>('search');
const city = read<CityPage>('cities/ca-foster-city');
const places = read<PlaceLookup[]>('places/ca-sample');

/** Every source_id and source_ids value anywhere in a page. */
function cited(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, v]) =>
    key === 'source_id' || key === 'source_ids' ? [v as string | string[]].flat() : cited(v),
  );
}

test('every fixture matches the contract', () => {
  expect(facilities).toHaveLength(6);
  for (const page of facilities) expect(errors('FacilityPage', page), page.slug).toEqual([]);
  for (const chunk of chunks) expect(errors('SearchChunk', chunk), chunk.key).toEqual([]);
  expect(errors('CityPage', city)).toEqual([]);
  for (const place of places) expect(errors('PlaceLookup', place), place.key).toEqual([]);
  for (const row of read<SourceFreshness[]>('freshness')) expect(errors('SourceFreshness', row), row.source).toEqual([]);
});

test('every fact cites a listed source, and every quote is word for word', () => {
  for (const page of [...facilities, city]) {
    const listed = page.sources.map((s) => s.id);
    expect(cited(page).filter((id) => !listed.includes(id)), page.slug).toEqual([]);
  }
  for (const { record, slug } of facilities) {
    const items = [...record.inspections.flatMap((i) => i.findings), ...record.rcfe_reports.flatMap((r) => r.items)];
    for (const { quotes, source_sentences } of items) {
      for (const quote of quotes) {
        expect(source_sentences.find((s) => s.id === quote.sentence_id)?.text, slug).toContain(quote.text);
      }
    }
  }
});

test('Devonshire Oaks keeps the 2023 harm finding and says since when', () => {
  const page = facility('devonshire-oaks');
  expect(page.ids.ccn).toBe('555813');
  expect(page.record.inspections.find((i) => i.date === '2023-08-01')).toMatchObject({
    complaint: true,
    source_id: 'cms_archive',
    as_of: '2024-06-26',
    findings: [{ tag: 'F0689', severity: 'G', in_current_source: false }],
  });
  expect(page.coverage.find((c) => c.source === 'cms_archive')).toMatchObject({
    since: '2023-08-01',
    note: expect.stringContaining('Inspections since 1 August 2023'),
  });
  expect(page.score.status).toBe('not_scored');
});

test('Westwood shows the $60,000 Class A fine as appealed', () => {
  const page = facility('westwood-post-acute');
  expect(page.ids.ccn).toBe('055750');
  expect(page.record.fines.find((f) => f.amount === 60000)).toMatchObject({
    source: 'state', class: 'A', issued: '2026-05-20', status: 'appealed',
  });
  const total = page.record.fines.filter((f) => f.source === 'state').reduce((sum, f) => sum + f.amount!, 0);
  expect(total).toBe(141000);
});

test("Atria's two licenses link to each other, and the new one carries the old record", () => {
  const now = facility('atria-foster-square-new');
  const old = facility('atria-foster-square-old');
  expect([now.ids.cdss_license, old.ids.cdss_license]).toEqual(['415601223', '415600980']);
  expect(now.owner_change).toMatchObject({ role: 'new', other_slug: old.slug, other_license: '415600980', date: '2026-07-24' });
  expect(old.owner_change).toMatchObject({ role: 'previous', other_slug: now.slug, other_license: '415601223', date: '2026-07-24' });
  expect(now.owner_change!.other_citations).toEqual(old.record.citations);
  expect(old.record.citations).toMatchObject({ type_a: 3, type_b: 11, allegations: 37, upheld: 8, not_proven: 25, false: 4 });
  expect(old).toMatchObject({ status: 'closed', closed_on: '2026-09-02' });
});

test("Janie's Home is a small home, and the US example has Medicare records only", () => {
  expect(facility('janies-home')).toMatchObject({ capacity: 6, small_home: true, ids: { cdss_license: '415600809' } });
  const us = facility('us-cms-example');
  expect(us).toMatchObject({ scope: 'us_cms', robots: 'noindex', kind: 'snf', state: 'nv', concern: { regulator: 'state' } });
  expect(us.sources.map((s) => s.id)).toEqual(['cms']);
});

test('Foster City search has the 11 places, with the same cards as their pages', () => {
  const chunk = chunks.find((c) => c.key === 'ca-san-mateo')!;
  expect(chunk.items).toHaveLength(11);
  expect(city.items).toEqual(chunk.items.filter((i) => i.city === 'Foster City'));
  expect(city.facility_count).toBe(6);
  const cards = new Map(chunks.flatMap((c) => c.items).map((i) => [i.slug, i]));
  for (const name of ['devonshire-oaks', 'atria-foster-square-new', 'janies-home', 'us-cms-example']) {
    const { slug, card } = facility(name);
    expect(cards.get(slug)).toEqual(card);
  }
  expect(places.map((p) => p.key)).toEqual(expect.arrayContaining(['city:ca:foster-city', 'zip:94404', 'city:nv:reno']));
  expect(places.filter((p) => !chunks.some((c) => c.key === p.chunk_key))).toEqual([]);
});

test('the made-up reviews are all marked as tests', () => {
  const sql = readFileSync('fixtures/app/10-test-reviews.sql', 'utf8');
  const ids = { [facility('devonshire-oaks').facility_id]: 2, [facility('janies-home').facility_id]: 2 };
  for (const [id, count] of Object.entries(ids)) expect(sql.split(`'${id}'`)).toHaveLength(count + 1);
  expect(sql.match(/INSERT OR REPLACE INTO reviews/g)).toHaveLength(4);
  expect(sql.match(/, 1, '2026-[^']+'\);$/gm)).toHaveLength(4);
});
