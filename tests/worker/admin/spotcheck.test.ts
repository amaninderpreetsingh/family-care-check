import type { APIContext } from 'astro';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import newLicense from '../../../fixtures/pages/facilities/atria-foster-square-new.json';
import oldLicense from '../../../fixtures/pages/facilities/atria-foster-square-old.json';
import { hiddenStateText } from '../../../src/lib/admin/hide';
import { getFacilityReviews } from '../../../src/lib/db/reviews-read';
import { env } from '../../../src/lib/env';
import { loadFacility } from '../../../src/lib/facility/load';
import { POST as resolve } from '../../../src/pages/admin/api/resolve';
import { POST } from '../../../src/pages/admin/api/suppress';

const NEW = 'atria-at-foster-square-foster-city-ca';
const OLD = 'atria-at-foster-square-foster-city-ca-license-415600980';
const SECOND = 'second-new-license';
const DAY = '2026-12-07';
const { FAKE_EXTERNALS, CF_ZONE_ID, CF_PURGE_TOKEN } = env;
const cloudflare = vi.fn<typeof fetch>();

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
async function sample(kind: 'summary' | 'review', slug: string, itemId: string, source_sentences: { id: string; text: string }[] = []) {
  const id = `${kind}-${slug}-${itemId}`;
  const json = JSON.stringify({ id, sample_date: DAY, kind, facility_slug: slug, item_id: itemId, source_sentences });
  await env.PAGES.prepare('INSERT OR REPLACE INTO spot_check_items (id, sample_date, json) VALUES (?, ?, ?)').bind(id, DAY, json).run();
  return id;
}
/** Presses Unpublish. Returns the result the owner is shown. */
const unpublish = (id: string, reason: string) => press({ id, reason });
async function press(form: Record<string, string>) {
  const request = new Request('https://example.test/admin/api/suppress', { method: 'POST', body: new URLSearchParams(form) });
  const redirect = (location: string, status: number) => new Response(null, { status, headers: { Location: location } });
  const response = await POST({ request, redirect } as unknown as APIContext);
  const location = response.headers.get('Location');
  return location ? new URL(location, request.url).searchParams.get('result') : response.status;
}
const rows = async (sql: string) => (await env.DB.prepare(sql).all()).results;
/** Without the second row of each hide, which lists the sentences. */
const suppressions = () =>
  rows("SELECT facility_id, object_type, object_id, reason FROM suppressions WHERE object_id NOT LIKE '%#sentences:%' ORDER BY id");
const logged = (type: string, id: string) =>
  rows(`SELECT actor, facility_id, action, reason FROM moderation_log WHERE object_type = '${type}' AND object_id = '${id}'`);
const hiddenOn = async (slug: string) => {
  const loaded = await loadFacility(slug);
  return loaded?.found === 'page' ? loaded.suppressed : null;
};
const purged = () =>
  cloudflare.mock.calls.flatMap(([, init]) => (JSON.parse(String(init?.body)) as { files: string[] }).files.map((url) => new URL(url).pathname));

async function addReview(facility: string) {
  const values = `'${facility}-1', '${facility}', '${facility}', 'published', '2026-12-01T10:00:00.000Z'`;
  const [review, price] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO reviews (submission_id, facility_id, facility_slug, status, published_at, relationship, body)
       VALUES (${values}, 'family_friend', 'Awful. Nobody came.')`,
    ),
    env.DB.prepare(
      `INSERT INTO price_reports (submission_id, facility_id, facility_slug, status, published_at, rate_cents, rate_period)
       VALUES (${values}, 612300, 'month')`,
    ),
    env.DB.prepare(
      `INSERT INTO review_summaries (facility_id, summary_json, review_count, model, generated_at)
       VALUES ('${facility}', '{"text":"Nobody came."}', 1, 'm', '2026-12-02T00:00:00.000Z')`,
    ),
  ]);
  return { review: String(review!.meta.last_row_id), price: String(price!.meta.last_row_id) };
}

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM suppressions').run();
  await savePage(newLicense);
  await savePage(oldLicense);
  await savePage({ ...newLicense, slug: SECOND, facility_id: 'f-second' });
  cloudflare.mockReset().mockImplementation(async () => Response.json({ success: true }));
  vi.stubGlobal('fetch', cloudflare);
  Object.assign(env, { FAKE_EXTERNALS: undefined, CF_ZONE_ID: 'zone', CF_PURGE_TOKEN: 'token' });
});
afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(env, { FAKE_EXTERNALS, CF_ZONE_ID, CF_PURGE_TOKEN });
});

test('an old license’s item is hidden on every license page that shows it, and both linked pages are purged', async () => {
  // Sampled from a new license's page. The old license links to another new one.
  const id = await sample('summary', SECOND, '415600980-18-1');
  expect(await unpublish(id, 'summary_wrong')).toBe('purged');

  const row = { facility_id: 'fcc-atria-foster-square-2016', reason: 'summary_wrong' };
  expect(await suppressions()).toEqual([{ ...row, object_type: 'ai_item', object_id: '415600980-18-1' }]);
  const log = [{ ...row, actor: 'owner', action: 'suppressed' }];
  expect(await logged('ai_item', '415600980-18-1')).toEqual(log);
  for (const slug of [SECOND, OLD, NEW]) expect(await hiddenOn(slug)).toEqual(['415600980-18-1']);
  expect(purged().sort()).toEqual([`/facility/${NEW}`, `/facility/${OLD}`, `/facility/${SECOND}`]);

  // Pressed again after a failed purge: purges again, without a second row.
  cloudflare.mockImplementationOnce(async () => Response.json({ success: false }, { status: 500 }));
  expect(await unpublish(id, 'other')).toBe('failed');
  expect(await suppressions()).toHaveLength(1);
  expect(await logged('ai_item', '415600980-18-1')).toEqual(log);
});

test('the new license’s own item is saved under the new license', async () => {
  expect(await unpublish(await sample('summary', NEW, '415601223-2-1'), 'personal_info')).toBe('purged');
  expect(await suppressions()).toMatchObject([{ facility_id: 'fcc-atria-foster-square-2026', object_id: '415601223-2-1' }]);
});

test('the state’s text is hidden on both license pages only when asked, and undo restores it', async () => {
  const item = '415600980-18-1';
  const key = `${item}#state-text`;
  const id = await sample('summary', NEW, item);
  const hideText = { id, action: 'hide-state-text' };
  expect(await press(hideText)).toBe('not unpublished');
  // An item reported under a home whose page doesn't show it.
  const wrongHome = await sample('summary', OLD, '415601223-2-1', [{ id: 's1', text: 'On the new license’s page only.' }]);
  expect(await press({ id: wrongHome, action: 'hide-state-text' })).toBe('not unpublished');
  expect(await suppressions()).toEqual([]);
  await unpublish(id, 'summary_wrong');
  for (const slug of [NEW, OLD]) expect(await hiddenOn(slug)).toEqual([item]);

  cloudflare.mockClear();
  expect(await press(hideText)).toBe('purged');
  for (const slug of [NEW, OLD]) expect(await hiddenOn(slug)).toEqual([item, key]);
  expect(new Set(purged())).toEqual(new Set([`/facility/${NEW}`, `/facility/${OLD}`]));
  const row = { actor: 'owner', facility_id: 'fcc-atria-foster-square-2016', reason: 'personal_info' };
  expect(await logged('ai_item', key)).toEqual([{ ...row, action: 'suppressed' }]);

  cloudflare.mockClear();
  const [hidden] = await hiddenStateText();
  expect(hidden).toMatchObject({ item, slug: OLD });
  const undo = { action: 'show-state-text', hidden: String(hidden!.id) };
  expect(await press(undo)).toBe('purged');
  // The AI summary stays off.
  for (const slug of [NEW, OLD]) expect(await hiddenOn(slug)).toEqual([item]);
  expect(new Set(purged())).toEqual(new Set([`/facility/${NEW}`, `/facility/${OLD}`]));
  const log = [{ ...row, action: 'suppressed' }, { ...row, action: 'restored' }];
  expect(await logged('ai_item', key)).toEqual(log);
  await press(undo);
  expect(await logged('ai_item', key)).toEqual(log);

  // Undo can't bring back an AI summary.
  const summary = await env.DB.prepare('SELECT id FROM suppressions WHERE object_id = ?').bind(item).first<number>('id');
  await press({ action: 'show-state-text', hidden: String(summary) });
  expect(await hiddenOn(OLD)).toEqual([item]);
});

test('a hide survives a new summary of the report, for the items that cite the same sentences', async () => {
  const [item, unrelated] = ['415600980-18-1', '415600980-18-2'];
  const cited = oldLicense.record.rcfe_reports.find((r) => r.id === '415600980-18')!.items[0]!.source_sentences;
  const id = await sample('summary', SECOND, item!, cited);
  await unpublish(id, 'personal_info');

  // New words, so new ids. The state also added a line at the top, so every sentence has a new number.
  const again = <T extends typeof newLicense | typeof oldLicense>(page: T): T => {
    const copy = structuredClone(page);
    for (const { items } of copy.record.rcfe_reports.filter((r) => r.id === '415600980-18')) {
      for (const i of items) {
        Object.assign(i, { id: `${i.id}-new`, plain: `In other words: ${i.plain}` });
        // Every item cites a line of the form too.
        i.source_sentences = [{ id: 's7', text: 'Type B' }, ...i.source_sentences.map((s) => ({ ...s, id: 's9' }))];
      }
    }
    return copy;
  };
  await env.PAGES.prepare('DELETE FROM facility_pages').run();
  await savePage(again(newLicense));
  await savePage(again(oldLicense));
  await savePage({ ...again(newLicense), slug: SECOND, facility_id: 'f-second' });
  for (const slug of [NEW, OLD]) expect(await hiddenOn(slug)).toEqual([item, `${item}-new`]);

  // The owner's list still has the old id.
  expect(await press({ id, action: 'hide-state-text' })).toBe('purged');
  for (const slug of [NEW, OLD]) {
    const hidden = await hiddenOn(slug);
    expect(hidden).toEqual([item, `${item}#state-text`, `${item}-new`, `${item}-new#state-text`]);
    expect(hidden).not.toContain(`${unrelated}-new`);
  }

  const [hidden] = await hiddenStateText();
  expect(await press({ action: 'show-state-text', hidden: String(hidden!.id) })).toBe('purged');
  for (const slug of [NEW, OLD]) expect(await hiddenOn(slug)).toEqual([item, `${item}-new`]);

  // Unpublished only after the new summary: the sample still has the sentences. Without them, nothing is hidden.
  await env.DB.prepare('DELETE FROM suppressions').run();
  expect(await unpublish(id, 'personal_info')).toBe('purged');
  for (const slug of [NEW, OLD]) expect(await hiddenOn(slug)).toEqual([item, `${item}-new`]);
  expect(await unpublish(await sample('summary', OLD, `${unrelated}-older`), 'personal_info')).toBe('gone');
  await env.PAGES.prepare('DELETE FROM facility_pages').run();
});

test('when the state rewords a report with hidden text, the owner is asked to recheck until they have', async () => {
  const item = '415600980-18-1';
  const id = await sample('summary', OLD, item);
  await unpublish(id, 'personal_info');
  await press({ id, action: 'hide-state-text' });
  const recheck = async () => (await hiddenStateText())[0]!.recheck;
  expect(await recheck()).toBeNull();

  const reword = async (text: string) => {
    const copy = structuredClone(oldLicense);
    const changed = copy.record.rcfe_reports.find((r) => r.id === '415600980-18')!.items[0]!;
    Object.assign(changed, { id: `${item}-new`, source_sentences: [{ id: 's1', text }] });
    await env.PAGES.prepare('DELETE FROM facility_pages WHERE slug = ?').bind(OLD).run();
    await savePage(copy);
  };
  await reword('Reworded by the state.');
  // The hide has lapsed.
  expect(await hiddenOn(OLD)).not.toContain(`${item}-new#state-text`);
  const seen = await recheck();
  expect(seen).toMatch(/^[0-9a-f]{16}$/);

  const done = async (value: string) => {
    const form = { queue: 'state-text', action: 'rechecked', id: String((await hiddenStateText())[0]!.id), seen: value };
    const request = new Request('https://example.test/admin/api/resolve', { method: 'POST', body: new URLSearchParams(form) });
    const redirect = (location: string) => new Response(null, { status: 303, headers: { Location: location } });
    return ((await resolve({ request, redirect } as unknown as APIContext)) as Response).headers.get('Location');
  };
  expect(await done('ann@example.org')).toContain('result=gone');
  expect(await recheck()).toBe(seen);
  expect(await done(seen!)).toContain('result=rechecked');
  expect(await recheck()).toBeNull();
  // The hide itself stays, and the next change asks again.
  expect(await hiddenOn(OLD)).toContain(`${item}#state-text`);
  await reword('Reworded a second time.');
  expect(await recheck()).not.toBeNull();
  await env.PAGES.prepare('DELETE FROM facility_pages').run();
});

test('reworded text with no AI summary can be hidden from the recheck alert, on both license pages, and undone', async () => {
  const item = '415600980-18-1';
  const raw = '415600980-18-s1';
  const id = await sample('summary', OLD, item);
  await unpublish(id, 'personal_info');
  await press({ id, action: 'hide-state-text' });

  const reworded = <T extends typeof newLicense | typeof oldLicense>(page: T): T => {
    const copy = structuredClone(page);
    const changed = copy.record.rcfe_reports.find((r) => r.id === '415600980-18')!.items[0]!;
    Object.assign(changed, { id: raw, check: 'pending', plain: null, quotes: [], source_sentences: [{ id: 's1', text: 'The state’s new words.' }] });
    return copy;
  };
  await env.PAGES.prepare('DELETE FROM facility_pages').run();
  await savePage(reworded(newLicense));
  await savePage(reworded(oldLicense));
  const [lapsed] = await hiddenStateText();
  expect(lapsed!.raw).toEqual([{ id: raw, text: 'The state’s new words.' }]);

  cloudflare.mockClear();
  const form = { queue: 'state-text', action: 'hide', id: String(lapsed!.id), item: raw };
  const request = new Request('https://example.test/admin/api/resolve', { method: 'POST', body: new URLSearchParams(form) });
  const redirect = (location: string) => new Response(null, { status: 303, headers: { Location: location } });
  const response = (await resolve({ request, redirect } as unknown as APIContext)) as Response;
  expect(response.headers.get('Location')).toBe('/admin/reports?did=hide-state-text&result=purged');
  for (const slug of [NEW, OLD]) expect(await hiddenOn(slug)).toContain(`${raw}#state-text`);
  expect(new Set(purged())).toEqual(new Set([`/facility/${NEW}`, `/facility/${OLD}`]));
  expect(await logged('ai_item', `${raw}#state-text`)).toMatchObject([{ action: 'suppressed', reason: 'personal_info' }]);

  const [hidden, first] = await hiddenStateText();
  expect(hidden).toMatchObject({ item: raw, recheck: null });
  expect(first!.raw).toEqual([]);
  expect(await press({ action: 'show-state-text', hidden: String(hidden!.id) })).toBe('purged');
  for (const slug of [NEW, OLD]) expect(await hiddenOn(slug)).not.toContain(`${raw}#state-text`);
  await env.PAGES.prepare('DELETE FROM facility_pages').run();
});

test('a hidden AI summary also leaves “3 things to know”', async () => {
  const slug = 'known-home';
  const text = 'From the March 2026 report: Hand soap was left unattended in shared bathrooms.';
  const know = [{ ...newLicense.know[0]!, text }, newLicense.know[1]!];
  await savePage({ ...newLicense, slug, facility_id: 'f-known', know });
  const texts = async () => {
    const loaded = await loadFacility(slug);
    return loaded?.found === 'page' ? loaded.page.know.map((k) => k.text) : null;
  };
  expect(await texts()).toEqual(know.map((k) => k.text));
  await unpublish(await sample('summary', slug, '415600980-18-1'), 'personal_info');
  expect(await texts()).toEqual([null, know[1]!.text]);
});

test('a review can’t be hidden without a guideline reason, so never for being negative', async () => {
  const { review } = await addReview('f-negative');
  const id = await sample('review', 'f-negative', review);
  for (const reason of ['', 'other', 'negative', 'summary_wrong', 'toString']) expect(await unpublish(id, reason)).toBe('no reason');
  expect(await unpublish('review-unknown', 'names')).toBe(404);
  expect(await suppressions()).toEqual([]);
  expect(await logged('review', review)).toEqual([]);
  expect(cloudflare).not.toHaveBeenCalled();
});

test('hiding a review also drops the summary, and its price only when the whole submission is bad', async () => {
  const named = await addReview('f-named');
  expect(await unpublish(await sample('review', 'f-named', named.review), 'names')).toBe('purged');
  const spam = await addReview('f-spam');
  expect(await unpublish(await sample('review', 'f-spam', spam.review), 'spam_ads')).toBe('purged');

  expect(await getFacilityReviews('f-named', 99)).toMatchObject({ reviews: [], prices: [{ families: 1 }], summary: null, removed: { names: 1 } });
  expect(await getFacilityReviews('f-spam', 99)).toMatchObject({ reviews: [], prices: [], summary: null, removed: { spam_ads: 1 } });
  expect(await rows("SELECT 1 FROM review_summaries WHERE facility_id IN ('f-named', 'f-spam')")).toEqual([]);
  expect(await logged('review', named.review)).toEqual([{ actor: 'owner', facility_id: 'f-named', action: 'suppressed', reason: 'names' }]);
  expect(await logged('price_report', spam.price)).toEqual([{ actor: 'owner', facility_id: 'f-spam', action: 'suppressed', reason: 'spam_ads' }]);
  expect(purged()).toEqual(['/facility/f-named', '/facility/f-spam']);
});
