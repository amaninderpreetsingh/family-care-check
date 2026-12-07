import { expect, test } from 'vitest';
import { getFacilityReviews } from '../../../src/lib/db/reviews-read';
import { env } from '../../../src/lib/env';

// Each test has its own facility.
const NOW = new Date('2026-12-07T20:00:00.000Z');
const EARLIER = '2026-12-01T10:00:00.000Z';
let next = 1;

async function insert(table: string, row: Record<string, unknown>): Promise<number> {
  const keys = Object.keys(row);
  const { meta } = await env.DB.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...Object.values(row))
    .run();
  return meta.last_row_id;
}

const submission = (facility: string) => ({
  submission_id: `s${next++}`, facility_id: facility, facility_slug: facility, status: 'published', published_at: EARLIER,
});
const review = (facility: string, row: Record<string, unknown> = {}) =>
  insert('reviews', { ...submission(facility), relationship: 'family_friend', body: 'Kind staff.', ...row });
const price = (facility: string, row: Record<string, unknown> = {}) =>
  insert('price_reports', { ...submission(facility), stay_type: 'assisted_living', rate_cents: 612_300, rate_period: 'month', ...row });
const hide = (facility: string, type: string, id: number | string, reason = 'names') =>
  insert('suppressions', { facility_id: facility, object_type: type, object_id: String(id), reason });
const email = () => insert('users_emails', { email_hmac: String(next++).padStart(64, '0') });

test('returns only published, unsuppressed reviews whose day has come, without private columns', async () => {
  const id = await review('f-shown', {
    submission_id: 'both', show_after: '2026-12-07', from_year: 2025, ratings_json: '{"care":2}', would_choose_again: 'no',
    body: 'Call lights went unanswered.', tip: 'Visit at lunch.', display_name: 'Maria', checks_json: '{"names":"ok"}',
  });
  await price('f-shown', { submission_id: 'both', bill_verified: 1 });
  const reply = await insert('facility_replies', { review_id: id, body: 'Thank you.', status: 'published' });
  for (const status of ['pending', 'awaiting_checks', 'held_checks']) await review('f-shown', { status });
  await review('f-shown', { show_after: '2026-12-08' });
  await review('f-shown', { show_after: '9999-12-31' });
  await hide('f-shown', 'review', await review('f-shown'));
  await review('f-other');

  const expected = {
    id, relationship: 'family_friend', from_year: 2025, to_year: null, ratings: { care: 2 }, would_choose_again: 'no',
    body: 'Call lights went unanswered.', tip: 'Visit at lunch.', display_name: 'Maria', bill_verified: true, reply: 'Thank you.',
  };
  expect((await getFacilityReviews('f-shown', 99, NOW)).reviews).toEqual([expected]);
  // Already 7 December in UTC, still the 6th in California.
  expect((await getFacilityReviews('f-shown', 99, new Date('2026-12-07T05:00:00.000Z'))).reviews).toEqual([]);

  await hide('f-shown', 'facility_reply', reply);
  expect((await getFacilityReviews('f-shown', 99, NOW)).reviews).toEqual([{ ...expected, reply: null }]);
});

test('counts removed and suppressed reviews once each by reason, and flags only a spike hold', async () => {
  await review('f-removed', { status: 'removed', removal_reason: 'spam_ads' });
  await hide('f-removed', 'review', await review('f-removed', { status: 'removed', removal_reason: 'names' }));
  await hide('f-removed', 'review', await review('f-removed'));
  await review('f-removed', { status: 'held_checks' });
  const before = await getFacilityReviews('f-removed', 99, NOW);
  expect(before.removed).toEqual({ names: 2, spam_ads: 1 });
  expect(before.held).toBe(false);

  await review('f-removed', { status: 'held_spike' });
  expect((await getFacilityReviews('f-removed', 99, NOW)).held).toBe(true);
});

test('a home of 6 or fewer beds shows nothing until 3 families have visible reports', async () => {
  const [a, b, c] = [await email(), await email(), await email()];
  await review('f-small', { email_id: a, submission_id: 'small-a' });
  await price('f-small', { email_id: a, submission_id: 'small-a' });
  await review('f-small', { email_id: a }); // the same family again, a year later
  await review('f-small', { email_id: b });
  await review('f-small', { email_id: c, show_after: '2026-12-08' });
  await insert('review_summaries', { facility_id: 'f-small', summary_json: '{}', review_count: 3, model: 'm', generated_at: EARLIER });

  const nothing = { too_few_reports: true, reviews: [], prices: [], summary: null };
  expect(await getFacilityReviews('f-small', 6, NOW)).toMatchObject(nothing);
  expect(await getFacilityReviews('f-small', null, NOW)).toMatchObject(nothing); // size unknown
  const bigger = await getFacilityReviews('f-small', 7, NOW);
  expect(bigger.reviews).toHaveLength(3);
  expect(bigger.summary).not.toBeNull();

  const nextDay = await getFacilityReviews('f-small', 6, new Date('2026-12-08T20:00:00.000Z'));
  expect(nextDay.too_few_reports).toBe(false);
  expect(nextDay.reviews).toHaveLength(4);
  expect(nextDay.prices).toHaveLength(1);
});

test('prices are only ever ranges, never the amount a family paid', async () => {
  await price('f-price', { rate_cents: 612_300, bill_verified: 1 });
  await price('f-price', { rate_cents: 700_000 });
  await price('f-price', { stay_type: 'long_term', rate_period: 'day', rate_cents: 41_000 });
  await price('f-price', { rate_cents: 0, payer: 'medi_cal' });
  await price('f-price', { rate_cents: 100, show_after: '9999-12-31' });
  await price('f-price', { rate_cents: 100, status: 'held_checks' });
  await hide('f-price', 'price_report', await price('f-price', { rate_cents: 9_900_000 }), 'wrong_place');

  expect((await getFacilityReviews('f-price', 99, NOW)).prices).toEqual([
    { stay_type: 'assisted_living', period: 'month', low: 6000, high: 7500, families: 2, bill_verified: 1 },
    { stay_type: 'long_term', period: 'day', low: 400, high: 425, families: 1, bill_verified: 0 },
  ]);
});

test('the summary goes away with any review it was written from', async () => {
  const ids = [await review('f-sum'), await review('f-sum'), await review('f-sum')];
  await insert('review_summaries', {
    facility_id: 'f-sum', summary_json: '{"text":"Kind staff."}', review_count: 3, model: 'm', generated_at: '2026-12-02T00:00:00.000Z',
  });
  await review('f-sum', { published_at: '2026-12-03T00:00:00.000Z' }); // newer than the summary
  await review('f-sum', { show_after: '2026-12-02' }); // not out yet: the summary was written on 1 December in California
  const summary = async () => (await getFacilityReviews('f-sum', 99, NOW)).summary;
  const shown = { content: { text: 'Kind staff.' }, review_count: 3, generated_at: '2026-12-02T00:00:00.000Z' };
  expect(await summary()).toEqual(shown);

  await hide('f-sum', 'review', ids[0]!, 'personal_info');
  expect(await summary()).toBeNull();
  await env.DB.prepare("UPDATE suppressions SET lifted_at = ? WHERE facility_id = 'f-sum'").bind(EARLIER).run();
  expect(await summary()).toEqual(shown);

  await hide('f-sum', 'review_summary', 'f-sum', 'Reported as misleading');
  expect(await summary()).toBeNull();
});
