import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, expect, test } from 'vitest';
import atria from '../../../fixtures/pages/facilities/atria-foster-square-new.json';
import devonshire from '../../../fixtures/pages/facilities/devonshire-oaks.json';
import nevada from '../../../fixtures/pages/facilities/us-cms-example.json';
import ConcernBand from '../../../src/components/facility/ConcernBand.astro';
import Faq from '../../../src/components/facility/Faq.astro';
import Nearby from '../../../src/components/facility/Nearby.astro';
import SectionNav from '../../../src/components/facility/SectionNav.astro';

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});

type Component = Parameters<AstroContainer['renderToString']>[0];
const render = (component: Component, props: Record<string, unknown>) => container.renderToString(component, { props });
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const all = (html: string, tag: string) => [...html.matchAll(new RegExp(`<${tag}[ >].*?</${tag}>`, 'gs'))].map((m) => m[0]);

// The county number is an example, not a real office.
const lines = [
  { kind: 'ombudsman', name: 'Ombudsman CRISISline', phone: '1-800-231-4024', counties: 'all' },
  { kind: 'hicap', name: 'HICAP', phone: '1-800-434-0222', counties: 'all' },
  { kind: 'ombudsman', name: 'Ombudsman of San Mateo County', phone: '650-555-0100', counties: ['San Mateo'] },
];

test('3 nearby cards link to each record, with Medicare stars or our draft score', async () => {
  const cards = all(await render(Nearby, { facility: devonshire }), 'article');
  expect(cards).toHaveLength(3);
  expect(cards[1]).toContain('href="/facility/brookside-skilled-nursing-hospital-san-mateo-ca"');
  expect(text(cards[1]!)).toBe(
    'Brookside Skilled Nursing Hospital Nursing home in San Mateo, 96 beds Distance 6.3 miles Medicare stars 5 of 5 From its record 1 state fine: $25,000 (May 2025)',
  );
  expect(text(all(await render(Nearby, { facility: atria }), 'article')[0]!)).toContain('Draft score 88 out of 100');
});

test('each common question is a closed accordion with its answer', async () => {
  const html = await render(Faq, { facility: devonshire });
  expect(html.match(/aria-expanded="false"/g)).toHaveLength(5);
  expect(text(html)).toContain('Who owns it? St. Therese Convalescent Hospital, Inc.');
});

test('a nursing home concern goes to CDPH, with the county Ombudsman first', async () => {
  const html = await render(ConcernBand, { concern: devonshire.concern, lines });
  expect([...html.matchAll(/href="(tel:[^"]+)"/g)].map((m) => m[1])).toEqual(['tel:+16505550100', 'tel:+18002314024']);
  expect(html).toContain(`href="${devonshire.concern.complaint_url}"`);
  expect(text(html)).toContain('California Department of Public Health (CDPH) district office for San Mateo County');
  expect(text(html)).not.toContain('CCLD');
});

test('an assisted living concern goes to CCLD; without a county line the CRISISline stands in', async () => {
  const html = await render(ConcernBand, { concern: atria.concern, lines: [] });
  expect([...html.matchAll(/href="(tel:[^"]+)"/g)].map((m) => m[1])).toEqual(['tel:+18002314024', 'tel:+18445388766']);
  expect(text(html)).toContain('Community Care Licensing (CCLD)');
  expect(text(html)).not.toContain('CDPH');
});

test('outside California, no California office or number is shown', async () => {
  const html = await render(ConcernBand, { concern: nevada.concern, lines });
  expect([...html.matchAll(/href="(tel:[^"]+)"/g)].map((m) => m[1])).toEqual(['tel:+18006771116']);
  expect(html).toContain('href="https://www.dpbh.nv.gov/"');
  expect(text(html)).not.toMatch(/California|CDPH|CCLD|CRISISline|San Mateo/);
});

test('the section bar and the phone menu link to the same sections', async () => {
  const html = await render(SectionNav, {
    items: [
      { id: 'report-card', label: 'Report card' },
      { id: 'faq', label: 'Common questions' },
    ],
  });
  const navs = all(html, 'nav');
  expect(navs.map((nav) => [...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]))).toEqual([
    ['#report-card', '#faq'],
    ['#report-card', '#faq'],
  ]);
  expect(navs[1]).toMatch(/^<nav[^>]* hidden/);
  expect(text(all(html, 'button')[0]!)).toBe('On this page: Report card');
});
