import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, expect, test } from 'vitest';
import ReportCard from '../../../src/components/facility/ReportCard.astro';
import type { FacilityPage, Tile } from '../../../src/lib/models/pages';

type Model = Pick<FacilityPage, 'kind' | 'score' | 'stars' | 'tiles' | 'sources'>;

const source = (id: string, name: string) => ({
  id, name, url: 'https://example.gov', as_of: '2026-11-01', agency_date: null, fetched_at: '2026-11-02T00:00:00Z', expected_days: 30,
});
const inspections: Tile = {
  id: 'inspections', title: 'Inspections', number: '1', number_label: 'resident harmed, Aug 2023',
  verdict: 'Found by a complaint inspection (level G).', badge: { tone: 'serious', text: 'Serious problem' },
  details: 'Routine visits: highest level F, no harm.',
  miss: { text: 'Harm-level finding, Aug 2023: dropped from Medicare’s current data.', source_id: 'cms_archive', as_of: '2024-06-26' },
  chart: {
    caption: 'Findings per routine federal inspection', unit: 'findings',
    rows: [{ label: 'Oct 2023', value: 14, display: '14' }, { label: 'Jan 2025', value: 6, display: '6' }, { label: 'Sep 2026', value: 7, display: '7' }],
  },
  source_ids: ['cms'], as_of: '2026-11-01',
};
const rehab: Tile = {
  id: 'rehab', title: 'Rehab results', number: '61.9%', number_label: 'went home after rehab',
  verdict: 'Compared with 50.6% nationally.', badge: { tone: 'good', text: 'Better than national' }, details: null, miss: null,
  chart: {
    caption: 'Medicare rehab patients who went home', unit: '%',
    rows: [{ label: 'Devonshire Oaks', value: 61.9, display: '61.9%' }, { label: 'National', value: 50.6, display: '50.6%' }],
  },
  source_ids: ['cms'], as_of: '2026-11-01',
};
const devonshire: Model = {
  kind: 'snf',
  score: { status: 'not_scored', quality: null, reasons: [], source_ids: ['cms'], as_of: '2026-11-01' },
  stars: { overall: 5, inspection: 5, staffing: 4, qm: 4, source_id: 'cms', as_of: '2026-11-01' },
  tiles: [inspections, rehab],
  sources: [source('cms', 'Medicare (CMS)'), source('cms_archive', 'Medicare (CMS) archived release')],
};

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});

const render = (over: Partial<Model> = {}) =>
  container.renderToString(ReportCard, { props: { facility: { ...devonshire, ...over } } });
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('a tile shows its number, verdict, badge and source, with every chart value behind "Show the numbers"', async () => {
  const html = await render({ tiles: [inspections] });
  const [face = '', behind = ''] = html.split('<details');
  expect(text(face)).toContain('Inspections 1 resident harmed, Aug 2023 Found by a complaint inspection (level G). Serious problem');
  expect(text(face)).toContain('Medicare (CMS). Data as of 1 November 2026.');
  expect(face).not.toContain('class="chart"');
  expect(text(`<details${behind}`)).toContain(
    'Show the numbers Hide the numbers Findings per routine federal inspection Oct 2023 14 Jan 2025 6 Sep 2026 7 Routine visits: highest level F, no harm.',
  );
});

test('only averages get the comparison colours: a list of dates is all this home', async () => {
  const colours = (html: string) => [...html.matchAll(/class="bar-(\w+)"/g)].map((m) => m[1]);
  expect(colours(await render({ tiles: [inspections] }))).toEqual(['this', 'this', 'this']);
  expect(colours(await render({ tiles: [rehab] }))).toEqual(['this', 'us']);
});

test('a "what other sites miss" callout has its own source and date', async () => {
  expect(text(await render())).toContain(
    'dropped from Medicare’s current data. Medicare (CMS) archived release. Data as of 26 June 2024.',
  );
});

test('a callout that names a competitor is not shown, and its tile still is', async () => {
  const names = [
    'A Place for Mom', 'caring.com', 'Seniorly', 'ReadyRule', 'ProPublica', 'U.S. News', 'Yelp', 'Google',
    'Assisted Living Magazine', 'EveryPlace.care',
  ];
  for (const name of names) {
    const miss = { text: `You won’t find this on ${name}.`, source_id: 'cms', as_of: '2026-11-01' };
    const words = text(await render({ tiles: [{ ...inspections, miss }] }));
    expect(words, name).not.toContain('You won’t find this');
    expect(words).toContain('resident harmed, Aug 2023');
  }
});

test('a nursing home gets Medicare’s stars, assisted living never does, and no tiles says so', async () => {
  expect(text(await render())).toContain('Medicare’s own stars: overall 5, inspections 5, quality 4, staffing 4');
  expect(text(await render({ kind: 'rcfe', stars: null }))).not.toContain('stars');
  expect(text(await render({ tiles: [] }))).toContain('We don’t have enough public records to make a report card for this home.');
});

test('the draft-score note shows only when the home has a score', async () => {
  const { score } = devonshire;
  const note = 'Our draft score uses the state record only.';
  expect(text(await render({ kind: 'rcfe', score: { ...score, status: 'scored', quality: 59 } }))).toContain(note);
  expect(text(await render({ kind: 'rcfe', score: { ...score, status: 'not_enough_data', quality: null } }))).not.toContain(note);
});
