import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, expect, test } from 'vitest';
import SnfComplaints from '../../../src/components/facility/record/SnfComplaints.astro';
import SnfFines from '../../../src/components/facility/record/SnfFines.astro';
import SnfInspections from '../../../src/components/facility/record/SnfInspections.astro';
import type { FacilityPage, FacilityRecord, Finding, Fine, Inspection } from '../../../src/lib/models/pages';

type Model = Pick<FacilityPage, 'slug' | 'name' | 'scope' | 'record' | 'coverage' | 'sources'>;

const source = (id: string, name: string) => ({
  id, name, url: 'https://example.gov', as_of: '2026-11-01', agency_date: null, fetched_at: '2026-11-02T00:00:00Z', expected_days: 30,
});
const base = {
  tag: 'F0805', tag_text: 'Food in the right form', severity: 'E' as const, source_url: 'https://example.gov/report', in_current_source: true,
  source_sentences: [{ id: 's1', text: 'Pureed carrots  failed the spoon test for five residents.' }],
};
const passed: Finding = {
  ...base, id: 'ok', check: 'passed', plain: 'AI: the food was too watery.', quotes: [{ text: 'carrots  failed the spoon test', sentence_id: 's1' }],
};
const harm2023: Finding = {
  ...base, id: 'harm', check: 'pending', plain: null, quotes: [], source_sentences: [], tag: 'F0689', tag_text: 'Accidents and supervision',
  severity: 'G', in_current_source: false,
};
const inspection = (date: string, complaint: boolean, findings: Finding[], over: Partial<Inspection> = {}): Inspection => ({
  id: date, date, type: 'federal', complaint, findings, note: null, source_id: 'cms', as_of: '2026-11-01', ...over,
});
const fine = (over: Partial<Fine>): Fine => ({
  id: 'f', source: 'state', kind: 'fine', class: null, amount: 25000, issued: '2026-01-14', reason: 'Too few nursing hours', status: 'paid',
  narrative_url: null, source_id: 'cdph', as_of: '2026-11-01', ...over,
});
const record: FacilityRecord = {
  inspections: [inspection('2023-08-01', true, [harm2023], { source_id: 'cms_archive' }), inspection('2026-09-11', false, [passed])],
  fines: [], complaints: { available: false, url: 'https://example.gov/chf', note: 'Not available here yet.', items: [] },
  staffing: null, rehab: null, money: null, owners: [], rcfe_reports: [], citations: null,
};
const devonshire: Model = {
  slug: 'devonshire-oaks', name: 'Devonshire Oaks', scope: 'ca_full', record,
  coverage: [
    { source: 'cms', since: '2023-10-27', note: null },
    { source: 'cms_archive', since: '2023-08-01', note: null },
    { source: 'cdph', since: '2021-01-01', note: null },
  ],
  sources: [source('cms', 'Medicare (CMS)'), source('cms_archive', 'Medicare archive'), source('cdph', 'State fines file (CDPH)')],
};

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});

type Component = Parameters<AstroContainer['renderToString']>[0];
const render = (component: Component, over: Partial<FacilityRecord> = {}, model: Partial<Model> = {}, suppressed: string[] = []) =>
  container.renderToString(component, {
    props: { facility: { ...devonshire, record: { ...record, ...over }, ...model }, suppressed },
  });
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('the 2023 harm finding Medicare dropped is called out and labelled', async () => {
  const words = text(await render(SnfInspections));
  expect(words).toContain('1 harm finding (2023). Since 1 August 2023');
  expect(words).toContain(
    '1 August 2023, complaint federal inspection: a resident was harmed (level G). Tag F0689: Accidents and supervision Dropped from Medicare’s current data.',
  );
  expect(words).toContain('11 September 2026, routine federal inspection: 1 finding, highest level E');
  expect(words).toContain('Level E, no actual harm. Tag F0805: Food in the right form');
  // Once in the callout, once in the list. Never on the current finding.
  expect(words.match(/Dropped from Medicare/g)).toHaveLength(2);
});

test('a passed item shows the AI text with its quote word for word', async () => {
  const html = await render(SnfInspections);
  expect(html).toContain('AI: the food was too watery.');
  expect(html).toContain('“carrots  failed the spoon test”');
  expect(html).toContain('href="https://example.gov/report"');
});

test('a failed, pending or suppressed item shows the source sentences and no AI text', async () => {
  // Breaks the contract on purpose: AI text left on an unchecked item must still not show.
  const unchecked = (check: string) => ({ inspections: [inspection('2026-09-11', false, [{ ...passed, check } as Finding])] });
  const pages = await Promise.all([
    render(SnfInspections, unchecked('failed')),
    render(SnfInspections, unchecked('pending')),
    render(SnfInspections, {}, {}, ['ok']),
  ]);
  for (const html of pages) {
    expect(html).not.toContain('AI: the food');
    expect(html).not.toContain('AI wrote');
    expect(html).toContain('“Pureed carrots  failed the spoon test for five residents.”');
  }
});

test('hidden state text is replaced by a neutral line that keeps the link', async () => {
  // Also without the AI item's own row: its quotes are the state's text too.
  for (const suppressed of [['ok', 'ok#state-text'], ['ok#state-text']]) {
    const html = await render(SnfInspections, {}, {}, suppressed);
    expect(html).not.toContain('carrots');
    expect(html).not.toContain('AI: the food');
    expect(text(html)).toContain(
      'Part of this report was hidden by Family Care Check because it contained personal details. The full report is on the state’s website.',
    );
    expect(html).toContain('href="https://example.gov/report"');
  }
});

test('state fines show class, amount and appealed or open; federal fines stay out of the state total', async () => {
  const words = text(await render(SnfFines, {
    fines: [
      fine({ class: 'A', amount: 60000, status: 'appealed' }),
      fine({ status: 'open' }),
      fine({ source: 'federal', amount: 18871, reason: null, status: null, source_id: 'cms' }),
    ],
  }));
  expect(words).toContain('State: 2 fines, $85,000. Federal: 1 fine, $18,871');
  expect(words).toContain('Class A $60,000 Appealed');
  expect(words).toContain('None $25,000 Open');
  expect(words).toContain('Appealed and open fines aren’t final.');
});

test('"no fines" is only said when we have the state file', async () => {
  expect(text(await render(SnfFines))).toContain('lists no fines for this home since 1 January 2021');
  const missing = text(await render(SnfFines, {}, { coverage: [], sources: [] }));
  expect(missing).toContain('Not available here yet');
  expect(missing).not.toContain('lists no fines');
});

test('complaints say "Not available here yet" and link to Cal Health Find, in California only', async () => {
  const html = await render(SnfComplaints);
  expect(text(html)).toContain('Not available here yet.');
  expect(html).toMatch(/<a href="https:\/\/example\.gov\/chf"[^>]*>Look up complaints for Devonshire Oaks on Cal Health Find/);
  const us = await render(SnfComplaints, {}, { scope: 'us_cms' });
  expect(text(us)).toContain('Not available here yet.');
  expect(us).not.toContain('Cal Health Find');
});
