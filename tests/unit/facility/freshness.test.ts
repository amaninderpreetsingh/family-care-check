import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import Banners from '../../../src/components/facility/Banners.astro';
import type { FacilityPage } from '../../../src/lib/models/pages';

type Model = Pick<FacilityPage, 'status' | 'closed_on' | 'owner_change' | 'address' | 'state' | 'sources'>;

const cms = {
  id: 'cms', name: 'Medicare (CMS)', url: 'https://data.cms.gov', as_of: '2026-01-01', agency_date: '2026-01-01',
  fetched_at: '2026-01-02T00:00:00Z', expected_days: 30,
};
const open: Model = {
  status: 'open', closed_on: null, owner_change: null, state: 'ca', sources: [cms],
  address: { street: '707 Thayer Lane', city: 'Foster City', zip: '94404', county: 'San Mateo', lat: null, lng: null },
};
const change = {
  other_slug: 'atria-other', other_license: '415600980', date: '2026-07-24', note: null, source_id: 'cdss', as_of: '2026-01-01',
};

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-02-01T00:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

const render = (over: Partial<Model> = {}) =>
  container.renderToString(Banners, { props: { facility: { ...open, ...over } } });
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('a record goes out of date by the clock alone, after its cadence plus 90 days', async () => {
  // 1 January + 30 + 90 days = 1 May.
  vi.setSystemTime(new Date('2026-05-01T00:00:00Z'));
  expect(await render()).not.toContain('out of date');
  vi.setSystemTime(new Date('2026-05-02T00:00:00Z'));
  const late = text(await render());
  expect(late).toContain('This record may be out of date');
  expect(late).toContain('Medicare (CMS), from 1 January 2026');
});

test('one late source is enough, and only that one is named; an archive is never late', async () => {
  vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));
  const archive = { ...cms, id: 'cms_archive', name: 'Medicare archive', as_of: '2023-08-01', expected_days: null };
  const fresh = { ...cms, id: 'cdph', name: 'State health department', as_of: '2026-05-20' };
  expect(await render({ sources: [archive, fresh] })).not.toContain('out of date');
  const late = text(await render({ sources: [archive, fresh, cms] }));
  expect(late).toContain('Medicare (CMS)');
  expect(late).not.toMatch(/Medicare archive|State health department/);
});

test('a closed home shows the date and a way to find open places', async () => {
  const html = await render({ status: 'closed', closed_on: '2025-03-09' });
  expect(text(html)).toContain('This home closed on 9 March 2025');
  expect(html).toMatch(/<a href="\/search\?q=Foster\+City%2C\+CA"[^>]*>Find open places nearby<\/a>/);
});

test('a new license links the previous one', async () => {
  const other_citations = {
    license: '415600980', type_a: 3, type_b: 5, published_reports: 40, complaint_visits: null, allegations: null,
    upheld: null, not_proven: null, false: null, source_id: 'cdss' as const, as_of: '2026-01-01',
  };
  const html = await render({ owner_change: { ...change, role: 'new', other_citations } });
  expect(text(html)).toContain('This home’s license changed on 24 July 2026');
  expect(text(html)).toContain('previous license (#415600980)');
  expect(html).toContain('href="/facility/atria-other"');
});

test('a license that closed because the owner changed does not say the home closed', async () => {
  const html = await render({
    status: 'closed', closed_on: '2026-07-24', owner_change: { ...change, role: 'previous', other_citations: null },
  });
  expect(text(html)).toContain('This license closed on 24 July 2026');
  expect(text(html)).not.toContain('This home closed');
  expect(html).toContain('href="/facility/atria-other"');
  expect(html).toContain('Find open places nearby');
});
