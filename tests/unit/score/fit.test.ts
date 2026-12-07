import { expect, test } from 'vitest';
import type { PlanAnswers } from '../../../src/lib/plan/types';
import { type FitEntry, scoreFit } from '../../../src/lib/score/fit';

// A parent in Foster City with memory problems who pays from savings.
const answers: Partial<PlanAnswers> = {
  where: { zip: '94404', max_miles: 15, lat: 37.55, lng: -122.27, county: 'San Mateo' },
  help: ['bathing', 'memory'],
  savings: '50k_250k',
  coverage: ['medicare'],
};
const none = { memory: null, hospice: null, non_ambulatory: null, medicare: null, medicaid: null, alw: null };
const home: FitEntry = {
  kind: 'rcfe',
  scope: 'ca_full',
  lat: 37.55,
  lng: -122.27,
  quality: 59,
  flags: { ...none, memory: true },
};
const text = (r: ReturnType<typeof scoreFit>) => r.reasons.map((x) => x.text).join(' ');

test('a place that meets every need next door fits 100, and Match is half Quality, half Fit', () => {
  const r = scoreFit(answers, home);
  expect(r).toMatchObject({ fit: 100, quality: 59, match: 80 }); // 79.5 rounds up
  expect(text(r)).toContain('Memory care is listed on its license.');
  expect(r.reasons.at(-1)?.text).toBe('Ask for the full price in writing.');
  expect(scoreFit(answers, { ...home, quality: 0 }).match).toBe(50);
});

test('with no Quality score, Match is Fit and a reason says so', () => {
  const r = scoreFit(answers, { ...home, quality: null });
  expect(r).toMatchObject({ fit: 100, quality: null, match: 100 });
  expect(text(r)).toContain('No quality score yet, so this match is based on fit only.');
});

test('one unmet need is not averaged away, and unknown never counts as met', () => {
  const unknown = scoreFit(answers, { ...home, flags: none });
  const unmet = scoreFit(answers, { ...home, flags: { ...none, memory: false } });
  expect([unknown.fit, unmet.fit]).toEqual([75, 50]);
  expect(text(unmet)).toContain("Memory care isn't listed on its license.");
  const walking = (non_ambulatory: boolean | null) =>
    scoreFit({ ...answers, help: ['walking'] }, { ...home, flags: { ...none, non_ambulatory } });
  expect([walking(true).fit, walking(null).fit, walking(false).fit]).toEqual([100, 75, 50]);
  expect(text(walking(null))).toContain("Ask whether it can care for someone who can't walk without help.");
  expect(scoreFit({ ...answers, help: ['hospice'] }, { ...home, flags: { ...none, hospice: false } }).fit).toBe(50);
});

test('daily nursing care fits a nursing home, not assisted living', () => {
  const need: Partial<PlanAnswers> = { ...answers, help: ['nursing'] };
  expect(scoreFit(need, home).fit).toBe(50);
  expect(scoreFit(need, { ...home, kind: 'snf' }).fit).toBe(100);
});

test('distance lowers Fit, down to nothing at twice the chosen miles', () => {
  // 0.1447 degrees of latitude is 10 miles.
  const at10 = scoreFit(answers, { ...home, lat: 37.55 + 0.1447 });
  expect(at10.fit).toBe(92);
  expect(text(at10)).toContain('About 10 miles away in a straight line.');
  const at30 = scoreFit(answers, { ...home, lat: 37.55 + 0.4342 });
  expect(at30.fit).toBe(75);
  expect(text(at30)).toContain('farther than the 15 miles you chose');
  expect(scoreFit(answers, { ...home, lat: null }).fit).toBe(88);
});

test('who pays: the record that matters depends on the stay, and nobody is told they qualify', () => {
  const mediCal: Partial<PlanAnswers> = { ...answers, coverage: ['medi_cal'] };
  const waiver = scoreFit(mediCal, { ...home, flags: { ...none, memory: true, alw: true } });
  expect(waiver.fit).toBe(100);
  expect(text(waiver)).toContain('Only the county can say who qualifies.');
  expect(scoreFit(mediCal, { ...home, flags: { ...none, memory: true, alw: false } }).fit).toBe(75);

  const rehab: Partial<PlanAnswers> = { ...answers, help: ['rehab'] };
  const snf: FitEntry = { ...home, kind: 'snf', quality: null, flags: { ...none, medicare: true, medicaid: false } };
  expect(scoreFit(rehab, snf).fit).toBe(100);
  expect(scoreFit(rehab, { ...snf, flags: { ...snf.flags, medicare: false } }).fit).toBe(75);
  // No public record has a Medicare Advantage network (members may tick both Medicare
  // boxes) or says what an insurance policy covers.
  const advantage = scoreFit({ ...rehab, coverage: ['medicare', 'medicare_advantage'] }, snf);
  expect(advantage.fit).toBe(88);
  expect(text(advantage)).toContain("Medicare Advantage plan's network");
  const insured = scoreFit({ ...answers, savings: 'under_2k', coverage: ['ltc_insurance'] }, home);
  expect(insured.fit).toBe(88);
  expect(text(insured)).toContain('Ask the insurance company whether the policy covers this place.');
});
