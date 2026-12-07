import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, expect, test } from 'vitest';
import Hero from '../../../src/components/facility/Hero.astro';
import type { FacilityPage } from '../../../src/lib/models/pages';

type Model = Pick<
  FacilityPage,
  'slug' | 'kind' | 'state' | 'name' | 'type_line' | 'address' | 'phone' | 'score' | 'stars' | 'bottom_line' | 'facts' | 'sources'
>;

const one = { source_id: 'cms', as_of: '2026-11-01' };
const many = { source_ids: ['cms'], as_of: '2026-11-01' };
const source = (id: string, name: string) => ({
  id, name, url: 'https://example.gov', as_of: '2026-11-01', agency_date: null, fetched_at: '2026-11-02T00:00:00Z', expected_days: 30,
});
const devonshire: Model = {
  slug: 'devonshire-oaks', kind: 'snf', state: 'ca', name: 'Devonshire Oaks Nursing Center', type_line: 'Nursing home, 38 beds',
  address: { street: '3635 Jefferson Ave', city: 'Redwood City', zip: '94062', county: 'San Mateo', lat: null, lng: null },
  phone: '(650) 366-9503',
  score: { status: 'not_scored', quality: null, reasons: [], ...many },
  stars: { overall: 5, inspection: 5, staffing: 4, qm: 4, ...one },
  bottom_line: { text: 'a small home with high nurse time.', ...many },
  facts: [
    { label: 'Size', value: '38 beds', note: null, ...one },
    { label: 'Pays with', value: 'Medicare and Medi-Cal', note: null, ...one },
    { label: 'Listed charge', value: '$700 a day', note: null, source_id: 'hcai', as_of: '2025-12-31' },
    { label: 'Last inspection', value: 'September 2026', note: null, ...one },
  ],
  sources: [source('cms', 'Medicare (CMS)'), source('hcai', 'State money report (HCAI)')],
};

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});

const render = (over: Partial<Model> = {}) =>
  container.renderToString(Hero, { props: { facility: { ...devonshire, ...over } } });
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('a nursing home shows its name, one line, stars, bottom line, 4 facts and the trust line', async () => {
  const html = await render();
  const words = text(html);
  expect(html).toMatch(/<h1[^>]*>Devonshire Oaks Nursing Center<\/h1>/);
  expect(words).toContain('Nursing home, 38 beds, Redwood City');
  expect(words).toContain('5 of 5 Medicare stars No score yet');
  expect(words).not.toContain('out of 100');
  expect(words).toContain('The bottom line: a small home with high nurse time.');
  expect(words).toContain('Size 38 beds Pays with Medicare and Medi-Cal Listed charge $700 a day Not a price Last inspection September 2026');
  expect(words).toContain('Listed charge: State money report (HCAI), 31 December 2025.');
  expect(words).toContain('No sign-up. We never sell your info. No facility will call you.');
});

test('the one primary action is Add to compare; Call and Share or print are quiet', async () => {
  const html = await render();
  expect(html.match(/btn--primary/g)).toHaveLength(1);
  expect(html).toMatch(/<button class="btn btn--primary"[^>]* data-compare="devonshire-oaks" data-compare-name="Devonshire Oaks Nursing Center"/);
  expect(html).toContain('href="tel:+16503669503"');
  expect(html).toContain('data-dialog="dlg-share"');
  expect(await render({ phone: null })).not.toContain('tel:');
});

test('assisted living shows our draft score, or says there is too little data, never Medicare stars', async () => {
  const rcfe = { kind: 'rcfe' as const, stars: null };
  const scored = text(await render({ ...rcfe, score: { status: 'scored', quality: 59, reasons: [], ...many } }));
  expect(scored).toContain('59 out of 100 Quality score Draft');
  expect(scored).not.toContain('Medicare stars');
  const empty = text(await render({ ...rcfe, score: { status: 'not_enough_data', quality: null, reasons: [], ...many } }));
  expect(empty).toContain('Not enough data to score');
  expect(empty).not.toContain('Medicare stars');
});
