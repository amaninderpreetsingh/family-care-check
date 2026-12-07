import { expect, test } from 'vitest';
import checklist from '../../../src/data/plan/checklist.json';
import countyCosts from '../../../src/data/plan/county-costs.json';
import mediCal from '../../../src/data/plan/medi-cal.json';
import medicare from '../../../src/data/plan/medicare.json';
import va from '../../../src/data/plan/va.json';
import { buildPlan } from '../../../src/lib/plan/rules';
import type { Coverage, HelpNeed, PlanAnswers } from '../../../src/lib/plan/types';

// A parent in Foster City with memory problems, as in the approved mock.
const parent: PlanAnswers = {
  who: 'parent',
  where: { zip: '94404', max_miles: 15, lat: 37.55, lng: -122.27, county: 'San Mateo' },
  help: ['bathing', 'memory'],
  when: 'months',
  savings: '50k_250k',
  income: '2k_4k',
  home: 'yes',
  veteran: 'no',
  coverage: ['medicare'],
};
const livingIn = (zip: string, county: string): PlanAnswers => ({ ...parent, where: { ...parent.where, zip, county } });
const HICAP_FIRST = 'Talk to a free counselor first (HICAP)';

test('the mock family gets a care level, a sourced county cost, who pays and 7 steps', () => {
  const plan = buildPlan(parent);
  expect(plan.care_level.id).toBe('memory_care');
  expect(plan.cost.nursing_home).toMatchObject({ value: 597, area: 'San Mateo County', as_of: '2026-02-17' });
  expect(plan.cost.nursing_home?.source_url).toMatch(/^https:\/\/hcai\.ca\.gov\//);
  expect(plan.cost.assisted_living).toBeNull();
  expect(plan.cost.text).toContain('not a price');
  expect(plan.who_pays.map((p) => p.id)).toEqual(['medicare', 'medi_cal', 'own_money']);
  expect(plan.steps).toHaveLength(7);
  expect(plan.steps[0]).toMatchObject({ title: HICAP_FIRST, phone: { number: '1-800-434-0222' } });
});

test('the help needed sets the care level', () => {
  const level = (...help: HelpNeed[]) => buildPlan({ ...parent, help }).care_level.id;
  expect(level('nursing', 'rehab')).toBe('rehab');
  expect(level('memory', 'nursing')).toBe('nursing_home');
  expect(level('medicines', 'walking')).toBe('assisted_living');
  expect(level()).toBe('not_sure');
});

test('HICAP is step 1 unless neither Medicare nor Medi-Cal comes up', () => {
  const firstStep = (savings: PlanAnswers['savings'], ...coverage: Coverage[]) =>
    buildPlan({ ...parent, savings, coverage }).steps[0]?.title;
  expect(firstStep('over_250k', 'medicare_advantage')).toBe(HICAP_FIRST);
  expect(firstStep('over_250k', 'medi_cal')).toBe(HICAP_FIRST);
  expect(firstStep('under_2k', 'va')).toBe(HICAP_FIRST);
  expect(firstStep('over_250k', 'ltc_insurance')).not.toBe(HICAP_FIRST);
});

test("a county with no figure gets California's, and another state gets no California advice", () => {
  expect(buildPlan(livingIn('93301', 'Kern')).cost.nursing_home).toMatchObject({ value: 405, area: 'California' });
  const nevada = buildPlan(livingIn('89501', 'Washoe'));
  expect(nevada.cost.nursing_home).toBeNull();
  expect(JSON.stringify(nevada)).not.toMatch(/Medi-Cal|HICAP/);
});

test('no mix of answers gives an eligibility verdict', () => {
  const verdict =
    /\b(you|they|he|she|mom|dad|parent|spouse)(?! who)( [\w']+)? (qualify|qualifies|get)\b|\b(you|they)'ll (get|qualify)\b|\b(in)?eligible\b/i;
  for (const bad of ['You qualify', "they won't qualify", 'you are eligible', 'You will get']) {
    expect(bad).toMatch(verdict);
  }

  const helps: HelpNeed[][] = [[], ['bathing'], ['memory', 'walking'], ['nursing'], ['rehab', 'nursing']];
  const coverages: Coverage[][] = [[], ['medicare'], ['medicare_advantage', 'medi_cal'], ['ltc_insurance', 'va']];
  const texts = new Set<string>();
  for (const base of [parent, livingIn('93301', 'Kern'), livingIn('95501', 'Humboldt'), livingIn('89501', 'Washoe')]) {
    for (const help of helps) {
      for (const coverage of coverages) {
        for (const savings of ['under_2k', '50k_250k', 'over_250k'] as const) {
          const plan = buildPlan({ ...base, help, coverage, savings });
          expect(plan.steps).toHaveLength(7);
          texts.add(JSON.stringify(plan));
        }
      }
    }
  }
  // Who should spend savings depends on the stay, the coverage and the spouse, so we never say it.
  expect([...texts].join()).not.toContain('paying from savings');
  expect([...texts].flatMap((text) => text.match(verdict)?.[0] ?? [])).toEqual([]);
});

test('every number in the plan data has a source, a date and an owner check', () => {
  const unsourced: string[] = [];
  const walk = (node: unknown, path: string, sourced: boolean) => {
    if (node && typeof node === 'object') {
      const { source_url, as_of, verify_by } = node as Record<string, unknown>;
      const ok = /^https:/.test(String(source_url)) && /^\d{4}-\d\d-\d\d$/.test(String(as_of)) && verify_by === 'owner';
      for (const [key, value] of Object.entries(node)) walk(value, `${path}.${key}`, ok);
    } else if (/\d/.test(String(node)) && !sourced) unsourced.push(path);
  };
  walk({ checklist, countyCosts, mediCal, medicare, va }, 'plan', false);
  expect(unsourced).toEqual([]);
  for (const entry of Object.values(mediCal)) expect(entry.verify_note).toBe('verify with DHCS before launch');
  for (const entry of Object.values(va)) expect(entry.verify_note).toBe('verify with VA before launch');
});
