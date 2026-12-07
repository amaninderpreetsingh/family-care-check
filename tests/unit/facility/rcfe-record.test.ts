import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, expect, test } from 'vitest';
import atriaNew from '../../../fixtures/pages/facilities/atria-foster-square-new.json';
import atriaOld from '../../../fixtures/pages/facilities/atria-foster-square-old.json';
import janies from '../../../fixtures/pages/facilities/janies-home.json';
import RcfeComplaints from '../../../src/components/facility/record/RcfeComplaints.astro';
import RcfeLicense from '../../../src/components/facility/record/RcfeLicense.astro';
import RcfeReports from '../../../src/components/facility/record/RcfeReports.astro';
import type { FacilityPage } from '../../../src/lib/models/pages';

const atria = atriaNew as unknown as FacilityPage;
const previous = atriaOld as unknown as FacilityPage;
const smallHome = janies as unknown as FacilityPage;

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});

type Component = Parameters<AstroContainer['renderToString']>[0];
const render = (component: Component, facility: FacilityPage, suppressed: string[] = []) =>
  container.renderToString(component, { props: { facility, suppressed } });
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
/** The text under the heading that names this license. */
const under = (html: string, license: string) =>
  text(html.split(/(?=<h4)/).find((part) => text(part.split('</h4>')[0] ?? '').includes(license)) ?? '');

test('complaints show what was alleged and what the state decided', async () => {
  const html = await render(RcfeComplaints, atria);
  expect(html).toContain('id="r-complaints"');
  const words = text(html);
  expect(words).toContain('Previous license: 37 allegations, 8 upheld');
  expect(words).toContain('29 March 2022 The home refused to take a resident back. Upheld. Serious (Type A) citation');
  expect(words).toContain('29 March 2022 “Resident sustained a fracture while in care” Not proven');
  expect(words).toContain('8 March 2022 “Questionable death” Found false');
});

test('records stay under the license they belong to, even when dated after the owner change', async () => {
  const complaints = await render(RcfeComplaints, atria);
  expect(under(complaints, '#415601223')).toContain('lists no complaint allegations under this license');
  // The new license began on 24 July 2026, but this visit is in the old license's file.
  expect(under(complaints, 'Previous license (#415600980)')).toContain('9 September 2026');

  const reports = await render(RcfeReports, atria);
  expect(under(reports, '#415601223')).toContain('23 September 2026, incident visit');
  expect(under(reports, '#415601223')).not.toContain('2022');
  expect(under(reports, 'Previous license (#415600980)')).toContain('3 serious (Type A) and 11 Type B citations');
});

test('a note explains when the state counts more citations than the reports show', async () => {
  const note = 'The state counts more citations than the reports here show.';
  const words = text(await render(RcfeReports, smallHome));
  expect(words).toContain('24 serious (Type A) and 7 Type B citations');
  expect(words).toContain('10 published reports');
  expect(words).toContain(`${note} These reports list 10 Type A and 2 Type B.`);

  const citations = { ...smallHome.record.citations!, type_a: 10, type_b: 2 };
  const matching = { ...smallHome, record: { ...smallHome.record, citations } };
  expect(text(await render(RcfeReports, matching))).not.toContain(note);
});

test('suppressed AI text is replaced by the state’s own words', async () => {
  const ai = 'The home refused to take a resident back.';
  for (const component of [RcfeComplaints, RcfeReports]) {
    expect(text(await render(component, atria))).toContain(ai);
    const words = text(await render(component, atria, ['415600980-1-1']));
    expect(words).not.toContain(ai);
    expect(words).toContain('“Facility refused to accept resident back to the facility”');
  }
});

test('hidden state text is replaced by a neutral line', async () => {
  for (const component of [RcfeComplaints, RcfeReports]) {
    const words = text(await render(component, atria, ['415600980-1-1', '415600980-1-1#state-text']));
    expect(words).not.toContain('Facility refused to accept resident back to the facility');
    expect(words).not.toContain('The home refused to take a resident back.');
    expect(words).toContain(
      'Part of this report was hidden by Family Care Check because it contained personal details. The full report is on the state’s website.',
    );
  }
});

test('missing counts and reports never read as a clean record', async () => {
  const unread = { ...smallHome.record.rcfe_reports[0]!, items: [] };
  for (const rcfe_reports of [[], [unread]]) {
    const unknown = { ...smallHome, record: { ...smallHome.record, citations: null, rcfe_reports } };
    for (const component of [RcfeComplaints, RcfeReports]) {
      const words = text(await render(component, unknown));
      expect(words).toContain('Not available here yet');
      expect(words).not.toMatch(/\bno (complaint|citation)|\b0 /i);
    }
  }
});

test('reports we never read are not counted as 0', async () => {
  const citations = { ...smallHome.record.citations!, published_reports: null };
  const words = text(await render(RcfeReports, { ...smallHome, record: { ...smallHome.record, citations, rcfe_reports: [] } }));
  expect(words).toContain('We haven’t read this home’s reports.');
  expect(words).not.toMatch(/(\b0|null) published report/);
});

test('the license section shows size, who it may serve and the other license', async () => {
  const html = await render(RcfeLicense, atria);
  expect(html).toContain('id="r-license"');
  const words = text(html);
  expect(words).toContain('New license July 2026');
  expect(words).toContain('Licensed for 216 residents');
  expect(words).toContain('Memory care (dementia): yes');
  expect(words).toContain('Hospice care: up to 10 people');
  expect(words).toContain('707 Thayer Lessee LLC');
  expect(words).toContain('Previous license #415600980');
  expect(html).toContain('href="/facility/atria-at-foster-square-foster-city-ca-license-415600980"');
  expect(text(await render(RcfeLicense, previous))).toContain('License closed September 2026');

  const unsure = text(await render(RcfeLicense, { ...smallHome, care: { ...smallHome.care!, dementia: null, bedridden: 0 } }));
  expect(unsure).toContain('Memory care (dementia): not known. Ask the home');
  expect(unsure).toContain('People who can’t get out of bed: no');
});
