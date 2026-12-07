import type { APIContext } from 'astro';
import { beforeEach, expect, test } from 'vitest';
import newLicense from '../../../fixtures/pages/facilities/atria-foster-square-new.json';
import oldLicense from '../../../fixtures/pages/facilities/atria-foster-square-old.json';
import { hideStateText, liveItems } from '../../../src/lib/admin/hide';
import { correctionQueue, openReports, publicCorrections } from '../../../src/lib/admin/queues';
import { getFacilityReviews } from '../../../src/lib/db/reviews-read';
import { env } from '../../../src/lib/env';
import { loadFacility } from '../../../src/lib/facility/load';
import { POST } from '../../../src/pages/admin/api/resolve';

const { slug: NEW, facility_id: NEW_ID } = newLicense;
const OLD_ITEM = '415600980-18-1';
/** Never used twice, because log rows stay. */
let nextId = 1;

async function savePage(page: typeof newLicense | typeof oldLicense) {
  const { slug, facility_id, kind, scope, state, status, robots, name, data_changed_at } = page;
  const model = await new Response(new Blob([JSON.stringify(page)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  await env.PAGES.prepare(
    `INSERT OR IGNORE INTO facility_pages (slug, facility_id, kind, scope, state, status, robots, name, city, data_changed_at, hash, card, model)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Foster City', ?, 'h', '{}', ?)`,
  )
    .bind(slug, facility_id, kind, scope, state, status, robots, name, data_changed_at, model)
    .run();
}
/** Presses a button. Returns the result the owner is shown. */
async function resolve(fields: Record<string, string>) {
  const request = new Request('https://example.test/admin/api/resolve', { method: 'POST', body: new URLSearchParams(fields) });
  const redirect = (location: string, status: number) => new Response(null, { status, headers: { Location: location } });
  const response = await POST({ request, redirect } as unknown as APIContext);
  const location = response.headers.get('Location');
  return location ? new URL(location, request.url).searchParams.get('result') : response.status;
}
const report = (type: 'review' | 'ai_item', objectId: string, reporter: 'user' | 'facility', reason: string) =>
  env.DB.prepare(
    `INSERT INTO reports (id, facility_id, facility_slug, object_type, object_id, reporter, reason, details)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'It is unfair') RETURNING id`,
  )
    .bind(nextId++, NEW_ID, NEW, type, objectId, reporter, reason)
    .first<number>('id')
    .then(String);
const correction = (claim: string) =>
  env.DB.prepare(
    `INSERT INTO correction_requests (id, facility_id, facility_slug, requester, field, claim, evidence_url)
     VALUES (?, ?, ?, 'facility', 'contact', ?, 'https://example.org/private') RETURNING id`,
  )
    .bind(nextId++, NEW_ID, NEW, claim)
    .first<number>('id')
    .then(String);
const logged = async (type: string, id: string) =>
  (
    await env.DB.prepare('SELECT actor, action, reason, details_json FROM moderation_log WHERE object_type = ? AND object_id = ? ORDER BY id')
      .bind(type, id)
      .all()
  ).results;
const shownReviews = async () => (await getFacilityReviews(NEW_ID, 99)).reviews.map(({ id }) => id);

beforeEach(async () => {
  await env.DB.batch(['reports', 'correction_requests', 'suppressions', 'reviews'].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  await env.DB.prepare(
    `INSERT INTO reviews (id, submission_id, facility_id, facility_slug, relationship, body, status, published_at)
     VALUES (1, 's1', ?, ?, 'family_friend', 'Awful. Nobody came.', 'published', '2026-12-01T10:00:00.000Z')`,
  )
    .bind(NEW_ID, NEW)
    .run();
  await savePage(newLicense);
  await savePage(oldLicense);
});

test('a review reported for being negative can’t be removed without a guideline reason, and stays when the report is closed', async () => {
  const id = await report('review', '1', 'facility', 'other');
  expect(await openReports()).toMatchObject({
    total: 1,
    reports: [{ reporter: 'facility', name: newLicense.name, details: 'It is unfair', review: { body: 'Awful. Nobody came.' }, hidden: null }],
  });

  for (const reason of ['', 'other', 'negative', 'summary_wrong', 'toString']) {
    expect(await resolve({ queue: 'reports', id, action: 'remove', note: 'The home is upset', reason })).toBe('no reason');
  }
  expect(await resolve({ queue: 'reports', id, action: 'remove', note: 'The home is upset' })).toBe('no reason');
  expect(await shownReviews()).toEqual([1]);
  expect(await logged('report', id)).toEqual([]);

  // A reason left in the form does nothing when the owner only closes the report.
  expect(await resolve({ queue: 'reports', id, action: 'close', note: 'Only negative', reason: 'names' })).toBe('closed');
  expect(await shownReviews()).toEqual([1]);
  expect((await openReports()).total).toBe(0);
  expect(await logged('report', id)).toEqual([{ actor: 'owner', action: 'closed', reason: null, details_json: '{"note":"Only negative"}' }]);
});

test('a review that breaks a rule is removed, and the note is logged', async () => {
  const id = await report('review', '1', 'user', 'names');
  expect(await resolve({ queue: 'reports', id, action: 'remove', note: 'Names a nurse', reason: 'names' })).toBe('purged');
  expect(await getFacilityReviews(NEW_ID, 99)).toMatchObject({ reviews: [], removed: { names: 1 } });
  expect(await logged('report', id)).toEqual([{ actor: 'owner', action: 'removed', reason: 'names', details_json: '{"note":"Names a nurse"}' }]);
  expect(await env.DB.prepare('SELECT status, resolution FROM reports').first()).toEqual({ status: 'resolved', resolution: 'Names a nurse' });
  expect(await resolve({ queue: 'reports', id, action: 'close', note: 'Again' })).toBe('already closed');
});

test('a reported AI summary is removed only if the page shows it', async () => {
  const madeUp = await report('ai_item', 'ann@example.org', 'user', 'other');
  const real = await report('ai_item', OLD_ITEM, 'user', 'summary_wrong');
  const remove = (id: string) => resolve({ queue: 'reports', id, action: 'remove', note: 'Wrong date', reason: 'summary_wrong' });
  expect(await remove(madeUp)).toBe('not found');
  expect(await logged('ai_item', 'ann@example.org')).toEqual([]);

  // Another report of the same item, saved under the old license, still says it was removed.
  expect(await remove(real)).toBe('purged');
  expect(await loadFacility(NEW)).toMatchObject({ suppressed: [OLD_ITEM] });
  await report('ai_item', OLD_ITEM, 'user', 'other');
  expect((await openReports()).reports.map((r) => r.hidden)).toEqual([null, 'summary_wrong']);
});

test('a reported summary that was written again is removed only after the owner has seen the new one', async () => {
  // Reported under an id the page no longer has. The spot_check job copied what it cited.
  const was = `${OLD_ITEM}-before`;
  const { source_sentences } = oldLicense.record.rcfe_reports.find((r) => r.id === '415600980-18')!.items[0]!;
  const json = JSON.stringify({ kind: 'summary', facility_slug: NEW, item_id: was, source_sentences });
  await env.PAGES.prepare("INSERT INTO spot_check_items (id, sample_date, json) VALUES ('was', '2026-12-01', ?)").bind(json).run();
  const id = await report('ai_item', was, 'user', 'summary_wrong');
  const remove = (live?: string) =>
    resolve({ queue: 'reports', id, action: 'remove', note: 'Wrong date', reason: 'summary_wrong', ...(live && { live }) });

  expect(await liveItems(NEW, was)).toMatchObject({ summaries: [{ id: OLD_ITEM }], stateText: true });
  for (const seen of [undefined, 'an-older-one']) expect(await remove(seen)).toBe('written again');
  expect(await loadFacility(NEW)).toMatchObject({ suppressed: [] });
  expect(await remove(OLD_ITEM)).toBe('purged');
  expect(await loadFacility(NEW)).toMatchObject({ suppressed: [was, OLD_ITEM] });

  // "Gone" only once the state's own words are off the site too.
  await env.DB.prepare("UPDATE reports SET status = 'open'").run();
  expect(await remove()).toBe('state text only');
  await hideStateText(NEW, was);
  expect(await remove()).toBe('gone');
});

test('/corrections shows the owner’s note for a corrected request, and nothing the sender wrote', async () => {
  const fixed = await correction('Call Ann at 650-555-0100');
  const declined = await correction('Delete our fines');
  expect(await correctionQueue()).toMatchObject({ total: 2, open: [{ requester: 'facility', claim: 'Call Ann at 650-555-0100' }, {}], closed: [] });

  expect(await resolve({ queue: 'corrections', id: fixed, action: 'corrected', note: ' We updated the phone number. ' })).toBe('purged');
  expect(await resolve({ queue: 'corrections', id: declined, action: 'declined', note: 'The state lists them' })).toBe('purged');
  const shown = await publicCorrections();
  expect(shown).toEqual([
    { id: Number(fixed), field: 'contact', facility_slug: NEW, name: newLicense.name, note: 'We updated the phone number.', resolved_at: expect.any(String) },
  ]);
  expect(await logged('correction_request', declined)).toEqual([
    { actor: 'owner', action: 'declined', reason: null, details_json: '{"note":"The state lists them"}' },
  ]);

  // A published note can be taken down again.
  expect(await resolve({ queue: 'corrections', id: fixed, action: 'declined', note: 'Published by mistake' })).toBe('purged');
  expect(await publicCorrections()).toEqual([]);
  expect(await logged('correction_request', fixed)).toHaveLength(2);
});

test('a missing note, or one with an email address, changes nothing', async () => {
  const reportId = await report('review', '1', 'user', 'names');
  const requestId = await correction('Wrong phone');
  for (const note of ['', '  ', 'Asked ann@example.org']) {
    expect(await resolve({ queue: 'reports', id: reportId, action: 'remove', note, reason: 'names' })).toBe('no note');
    expect(await resolve({ queue: 'corrections', id: requestId, action: 'corrected', note })).toBe('no note');
  }
  expect(await shownReviews()).toEqual([1]);
  expect((await openReports()).total).toBe(1);
  expect((await correctionQueue()).total).toBe(1);
  expect([...(await logged('report', reportId)), ...(await logged('correction_request', requestId))]).toEqual([]);
});
