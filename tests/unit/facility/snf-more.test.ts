import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, expect, test } from 'vitest';
import SnfMoney from '../../../src/components/facility/record/SnfMoney.astro';
import SnfOwners from '../../../src/components/facility/record/SnfOwners.astro';
import SnfRehab from '../../../src/components/facility/record/SnfRehab.astro';
import SnfStaffing from '../../../src/components/facility/record/SnfStaffing.astro';
import type { FacilityRecord, Measure, Source } from '../../../src/lib/models/pages';

const source = (id: string, name: string): Source => ({
  id, name, url: 'https://example.gov', as_of: '2026-11-01', agency_date: null, fetched_at: '2026-12-03T00:00:00Z', expected_days: 31,
});
const sources = [source('cms', 'Medicare (CMS)'), source('pbj', 'Medicare payroll data'), source('hcai', 'State money reports (HCAI)')];

const measure = (over: Partial<Measure>): Measure => ({
  label: 'Registered nurse', period: 'Apr to Jun 2026', value: 1.21, display: '1.21', unit: 'hours per resident per day',
  state: null, us: null, county: null, adjusted: null, verdict: null, note: null, source_id: 'cms', as_of: '2026-11-01', ...over,
});
const percent = (label: string, value: number, us: number, over: Partial<Measure> = {}) =>
  measure({ label, value, display: `${value}%`, unit: '%', us, ...over });
const hcai = { source_id: 'hcai', as_of: '2026-02-11' };

// Mostly Devonshire Oaks, from the proof-of-concept report.
const record: Pick<FacilityRecord, 'staffing' | 'rehab' | 'money' | 'owners'> = {
  staffing: {
    rows: [
      measure({ state: 0.68, us: 0.69 }),
      measure({ label: 'Weekend total', value: 3.67, display: '3.67', state: 4.1, us: 3.43 }),
      measure({ label: 'Staff turnover', value: null, display: 'Not available', unit: '%', us: 45.3, note: 'The home didn’t send Medicare valid data.' }),
    ],
    conflicts: [
      {
        topic: 'Temp (agency) staff',
        values: [
          { display: '22.7%', text: 'of hands-on nursing hours in 2025', ...hcai },
          { display: '9.8%', text: 'in April to June 2026', source_id: 'pbj', as_of: '2026-11-01' },
        ],
        reason: 'The two sources measure it differently.',
      },
    ],
    note: null,
  },
  rehab: {
    rows: [
      percent('Went home', 61.9, 50.6, { adjusted: 'risk_adjusted', verdict: 'better' }),
      percent('Left for home, all payers', 44, 41, { adjusted: 'raw' }),
      percent('Back in hospital', 12.1, 10.9, { adjusted: 'risk_adjusted', verdict: 'same' }),
      percent('Infections', 9.9, 7.2, { adjusted: 'risk_adjusted', verdict: 'worse' }),
      measure({ label: 'Hospital stays', value: 1.34, display: '1.34', unit: 'per 1,000 resident days', us: 1.81, adjusted: 'risk_adjusted' }),
    ],
    note: null,
  },
  money: {
    year: 2025,
    rows: [
      measure({ label: 'Spent on nursing care', period: '2025', value: 190, display: '$190', unit: '$ per patient per day', state: 187, county: 234, ...hcai }),
      measure({ label: 'Listed self-pay charge', period: '2025', value: 700, display: '$700', unit: '$ per day', state: 405, county: 597, ...hcai }),
    ],
    payer_mix: [
      { label: 'Medi-Cal', percent: 82, ...hcai },
      { label: 'Medicare', percent: 15, ...hcai },
    ],
    note: null,
  },
  owners: [
    { name: 'Example Holdings, LLC', role: 'Owner', percent: 50, since: '2003-01-01', source_id: 'cms', as_of: '2026-11-01' },
    { name: 'Example Management', role: 'Manager', percent: null, since: null, source_id: 'cms', as_of: '2026-11-01' },
  ],
};

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').replace(/ ([.,;:])/g, '$1').trim();
const render = (component: Parameters<AstroContainer['renderToString']>[0], over: Partial<typeof record> = {}) =>
  container.renderToString(component, {
    props: { facility: { state: 'CA', address: { county: 'San Mateo' }, sources, record: { ...record, ...over } } },
  });

test('staffing is reported payroll, not a head count, and a missing number stays missing', async () => {
  const html = await render(SnfStaffing);
  const shown = text(html);
  expect(shown).toContain('payroll records the home reports. They aren’t a head count');
  expect(shown).toContain('This home 1.21 California 0.68 U.S. 0.69');
  expect(shown).toContain('This home 3.67 California 4.10 U.S. 3.43');
  expect(shown).toContain('Staff turnover (Apr to Jun 2026): Not available. The home didn’t send Medicare valid data.');
  expect(html.match(/<figure/g)).toHaveLength(2);
});

test('sources that disagree are both shown, each with its source, and one reason', async () => {
  const shown = text(await render(SnfStaffing));
  expect(shown).toContain(
    'Temp (agency) staff: sources disagree 22.7% of hands-on nursing hours in 2025 Source: State money reports (HCAI), 11 February 2026. 9.8% in April to June 2026 Source: Medicare payroll data, 1 November 2026. The two sources measure it differently.',
  );
  expect(shown.split('The two sources measure it differently.')).toHaveLength(2);
});

test('rehab uses Medicare’s verdicts and never puts risk-adjusted and raw rates in one table', async () => {
  const html = await render(SnfRehab);
  const tables = [...html.matchAll(/<table.*?<\/table>/gs)].map((m) => text(m[0]));
  expect(tables).toHaveLength(2);
  expect(tables[0]).toContain('Went home (Apr to Jun 2026) 61.9% 50.6% Better than national');
  expect(tables[0]).toContain('12.1% 10.9% No different from national');
  expect(tables[0]).toContain('9.9% 7.2% Worse than national');
  expect(tables[0]).toContain('Hospital stays, per 1,000 resident days (Apr to Jun 2026) 1.34 1.81');
  expect(tables[0]).not.toContain('all payers');
  expect(tables[1]).toContain('Left for home, all payers (Apr to Jun 2026) 44% 41% Medicare gives no verdict');
  expect(text(html)).toContain('Don’t compare a number in one table with a number in the other.');
});

test('money is as submitted, not audited, and a listed charge is never a price', async () => {
  const shown = text(await render(SnfMoney));
  expect(shown).toContain('2025, as submitted, not audited');
  expect(shown).toContain('signals to ask about, not proof');
  expect(shown).toContain('Spent on nursing care, per patient per day $190 $187 $234');
  expect(shown).toContain('Listed self-pay charge, per day $700 $405 $597');
  expect(shown).toContain('The listed charge is not the price anyone pays.');
  expect(shown).toContain('Medi-Cal 82%, Medicare 15%');
  expect(shown).toContain('Source: State money reports (HCAI), 11 February 2026.');
});

test('owners are named as listed, without a verdict', async () => {
  const html = await render(SnfOwners);
  expect(text(html)).toContain('Example Holdings, LLC Owner 50% 1 January 2003 Example Management Manager Not listed Not listed');
  expect(html).not.toMatch(/badge|callout/);
});

test('a home with no data says so in each section', async () => {
  const none = { staffing: null, rehab: null, money: null, owners: [] };
  for (const section of [SnfStaffing, SnfRehab, SnfMoney, SnfOwners]) {
    const html = await render(section, none);
    expect(text(html)).toContain('Not available. We don’t have');
    expect(html).not.toMatch(/<table|<figure|class="source"/);
  }
});
