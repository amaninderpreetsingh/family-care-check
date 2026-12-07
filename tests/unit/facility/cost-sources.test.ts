import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, expect, test } from 'vitest';
import atriaJson from '../../../fixtures/pages/facilities/atria-foster-square-new.json';
import atriaOldJson from '../../../fixtures/pages/facilities/atria-foster-square-old.json';
import devonshireJson from '../../../fixtures/pages/facilities/devonshire-oaks.json';
import CantTell from '../../../src/components/facility/CantTell.astro';
import Cost from '../../../src/components/facility/Cost.astro';
import Sources from '../../../src/components/facility/Sources.astro';
import type { PriceRange } from '../../../src/lib/db/reviews-read';
import type { FacilityPage } from '../../../src/lib/models/pages';

const devonshire = devonshireJson as unknown as FacilityPage;
const atria = atriaJson as unknown as FacilityPage;
const atriaOld = atriaOldJson as unknown as FacilityPage;

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});

const cost = (facility: FacilityPage, prices: PriceRange[] = []) =>
  container.renderToString(Cost, { props: { facility, prices } });
const text = (html: string) =>
  html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').replace(/ ([.,])/g, '$1').trim();
const items = (html: string, tag: string) =>
  [...html.matchAll(new RegExp(`<${tag}[ >].*?</${tag}>`, 'gs'))].map((m) => m[0]);

test('a nursing home’s listed charge is labelled as not the price anyone pays, with its source', async () => {
  const shown = text(await cost(devonshire));
  expect(shown).toContain('Listed charge, 2025 $700 a day Not the price anyone pays');
  expect(shown).toContain('State money report (HCAI) 2025, as submitted, unaudited, 11 February 2026.');
});

test('assisted living: price not public, 5 things to ask for, and no county range without a source', async () => {
  const html = await cost(atria);
  const shown = text(html);
  expect(shown).toContain('Price: not public');
  expect(shown).toContain('Ask Atria at Foster Square for these 5 things in writing');
  expect(items(html, 'li').map(text)).toEqual([
    'Base monthly rent for the room',
    'Care-level fee, and what moves someone to a higher level',
    'Memory-care add-on',
    'Move-in or community fee, and whether any of it is refunded',
    'How much the price went up each year for the last 3 years',
  ]);
  expect(shown).not.toMatch(/\$|county range|reported by families/i);
  // Nobody can ask a closed license.
  expect(text(await cost(atriaOld))).toContain('Ask for these 5 things in writing');
});

test('a sourced county range and family prices show as ranges, never as quotes', async () => {
  const county_range = { low: 4500, high: 9000, per: 'month' as const, source_id: 'cdss', as_of: '2026-12-03' };
  const shown = text(
    await cost({ ...atria, cost: { kind: 'not_public', listed_charge: null, ask_items: atria.cost.ask_items, county_range } }, [
      { stay_type: 'memory_care', period: 'month', low: 8000, high: 9500, families: 3, bill_verified: 1 },
      { stay_type: null, period: 'day', low: 200, high: 225, families: 1, bill_verified: 0 },
    ]),
  );
  expect(shown).toContain(
    'San Mateo County range $4,500 to $9,000 a month California (CDSS) statewide assisted living file, 3 December 2026.',
  );
  expect(shown).toContain('$8,000 to $9,500 a month for memory care, from 3 families, 1 verified with a bill.');
  expect(shown).toContain('$200 to $225 a day, from 1 family.');
  expect(shown).toContain('Reported by families');
  expect(shown).toContain('Not a quote');
});

test('what this page can’t tell you lists every item this home is missing', async () => {
  const html = await container.renderToString(CantTell, { props: { facility: devonshire } });
  expect(text(html)).toContain('What this page can’t tell you 6 things to ask about');
  expect(items(html, 'li').map(text)).toEqual([
    'Whether a bed is open today. Not public. Call.',
    'The price you’d pay. Not public. The listed charge is not a price, and prices families report are ranges, not quotes.',
    'Which Medicare Advantage plans it takes. Not public in one place. Ask the plan and the home.',
    'The list of complaints and what happened. Not available here yet. See Cal Health Find.',
    'Lawsuits, how families rate it, food and daily life. Not collected anywhere public. Visit, including on a weekend, and talk to the Ombudsman.',
    'Anything after the data dates on this page.',
  ]);
});

test('every source has its link, agency date, fetched date and the window it covers', async () => {
  const html = await container.renderToString(Sources, { props: { facility: devonshire } });
  // The archived release reaches further back than Medicare's current file. State fines (2021) aren't inspections.
  expect(text(html)).toContain('Inspections since 1 August 2023.');
  const rows = items(html, 'dl')[0]!.split('<dt').slice(1);
  expect(rows.map((row) => row.match(/href="([^"]+)"/)?.[1])).toEqual(devonshire.sources.map((s) => s.url));
  for (const row of rows) expect(text(row)).toContain('We fetched it 3 December 2026.');
  const [cms, , cdph, , hcai] = rows.map(text);
  expect(cms).toContain('Agency date: 1 November 2026.');
  expect(cms).toContain('Records since 27 October 2023.');
  expect(cdph).toContain('Agency date: none given.');
  expect(cdph).toContain('Records since 1 January 2021. State fines, 2021 to 2026.');
  expect(hcai).not.toContain('Records since');
});
