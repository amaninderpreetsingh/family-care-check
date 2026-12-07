import type { APIContext } from 'astro';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import atria from '../../../fixtures/pages/facilities/atria-foster-square-new.json';
import { env } from '../../../src/lib/env';
import type { DevOutboxRow, FacilityContactRow, FacilityReplyRow } from '../../../src/lib/models/app';
import { openReplyLink, savedReply } from '../../../src/lib/replies';
import { POST as contacts } from '../../../src/pages/admin/api/contacts';
import * as replyRoute from '../../../src/pages/api/facility-reply';
import { POST as report } from '../../../src/pages/api/reports';

const HOME = atria.slug;
const ANA = 'ana@example.com';

const rows = async <T>(table: string) => (await env.DB.prepare(`SELECT * FROM ${table} ORDER BY 1`).all<T>()).results;
const outbox = async () => (await env.DB.prepare('SELECT * FROM dev_outbox ORDER BY id').all<DevOutboxRow>()).results;
const contact = async (id: string) => (await rows<FacilityContactRow>('facility_contacts')).find((row) => String(row.id) === id)!;

/** Presses a button on /admin/facility-contacts. */
async function admin(fields: Record<string, string>) {
  const request = new Request('https://example.test/admin/api/contacts', { method: 'POST', body: new URLSearchParams(fields) });
  let code = '';
  const cookies = { set: (_name: string, value: string) => (code = value.split('.')[1]!) };
  const redirect = (location: string, status: number) => new Response(null, { status, headers: { Location: location } });
  const response = await contacts({ request, redirect, cookies } as unknown as APIContext);
  const query = new URL(response.headers.get('Location') ?? '/', request.url).searchParams;
  return { id: query.get('contact') ?? '', result: query.get('result'), code };
}
const add = () => admin({ action: 'add', facility: `https://familycarecheck.com/facility/${HOME}`, name: 'Ana Cruz', role: 'Administrator' });
const lastToken = async () => /\/facility-reply\/([0-9a-f]{64})/.exec((await outbox()).at(-1)?.text ?? '')?.[1] ?? '';

/** A verified contact, and the token emailed to them. */
async function verified(review: number) {
  const { id, code } = await add();
  expect((await admin({ action: 'verify', id, code, email: ANA, review: String(review) })).result).toBe('sent');
  return { id, token: await lastToken() };
}

let visitor = 0;
async function send(token: string, body: string, more: Record<string, unknown> = {}) {
  const request = new Request('https://example.test/api/facility-reply', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': `198.51.100.${++visitor}` },
    body: JSON.stringify({ token, body, 'cf-turnstile-response': 'good', ...more }),
  });
  return ((await replyRoute.POST({ request } as unknown as APIContext)) as Response).status;
}

async function addReview(status = 'published', facility = atria.facility_id) {
  const { meta } = await env.DB.prepare(
    `INSERT INTO reviews (submission_id, facility_id, facility_slug, status, verified_at, published_at, relationship, body)
     VALUES (?, ?, ?, ?, '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', 'family_friend', 'Awful. Nobody came.')`,
  )
    .bind(crypto.randomUUID(), facility, HOME, status)
    .run();
  return meta.last_row_id;
}

async function savePage(capacity: number) {
  const page = { ...atria, capacity };
  const model = await new Response(new Blob([JSON.stringify(page)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  await env.PAGES.batch([
    env.PAGES.prepare('DELETE FROM facility_pages'),
    env.PAGES.prepare(
      `INSERT INTO facility_pages (slug, facility_id, kind, scope, state, status, robots, name, city, data_changed_at, hash, card, model)
       VALUES (?, ?, 'rcfe', 'ca_full', 'CA', 'open', 'index', ?, 'Foster City', '2026-12-01', 'h', ?, ?)`,
    ).bind(HOME, page.facility_id, page.name, JSON.stringify({ capacity }), model),
  ]);
}

beforeEach(async () => {
  const tables = ['facility_replies', 'facility_contacts', 'reviews', 'reports', 'magic_tokens', 'users_emails', 'dev_outbox', 'budget_counters'];
  await env.DB.batch(tables.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  await env.DB.prepare("UPDATE config SET value_json = '80' WHERE key = 'cap.emails'").run();
  await savePage(120);
  // Turnstile says yes.
  vi.stubGlobal('fetch', async () => Response.json({ success: true }));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

test('only the right code, before it expires, verifies a contact and emails the link', async () => {
  const review = String(await addReview());
  const { id, code } = await add();
  expect(code).toMatch(/^\d{6}$/);
  const verify = (typed: string) => admin({ action: 'verify', id, code: typed, email: ANA, review });

  expect((await verify(code === '000000' ? '000001' : '000000')).result).toBe('wrong_code');
  expect((await admin({ action: 'send', id, review })).result).toBe('not_verified');
  await env.DB.prepare("UPDATE facility_contacts SET code_expires_at = '2026-01-01T00:00:00.000Z'").run();
  expect((await verify(code)).result).toBe('wrong_code');
  expect(await contact(id)).toMatchObject({ verified_at: null, email_id: null });
  expect(await outbox()).toEqual([]);

  const fresh = await admin({ action: 'code', id });
  expect((await verify(fresh.code)).result).toBe('sent');
  expect((await contact(id)).verified_at).not.toBeNull();
  expect(await outbox()).toMatchObject([{ to_email: ANA, text: expect.stringMatching(/\/facility-reply\/[0-9a-f]{64}\n/) }]);
  const log = env.DB.prepare("SELECT action FROM moderation_log WHERE object_type = 'facility_contact' ORDER BY id");
  expect((await log.all()).results).toEqual([{ action: 'verified' }, { action: 'link_sent' }]);
});

test('a review gets one reply, which waits for the checks', async () => {
  const review = await addReview();
  const { id, token } = await verified(review);
  // A second link to the same review, sent before the first was used.
  expect((await admin({ action: 'send', id, review: String(review) })).result).toBe('sent');
  const second = await lastToken();

  expect(await send(token, '  ')).toBe(400);
  const twice = await Promise.all([send(token, 'We are sorry.'), send(token, 'We are sorry.')]);
  // Also the answer to a retry, when the first answer was lost. Other words were not saved, so they get an error.
  expect(twice).toEqual([201, 201]);
  expect(await send(token, ' We are sorry. ')).toBe(201);
  expect(await send(token, 'Changed.')).toBe(410);
  expect(await send(second, 'Again.')).toBe(410);
  expect(await savedReply(token)).toBe('We are sorry.');
  expect(await savedReply('0'.repeat(64))).toBeNull();
  expect(await rows<FacilityReplyRow>('facility_replies')).toMatchObject([
    { review_id: review, contact_id: Number(id), body: 'We are sorry.', status: 'awaiting_checks', published_at: null },
  ]);
  expect((await admin({ action: 'send', id, review: String(review) })).result).toBe('no_review');
});

test('a link is for one review, and nothing a facility can send changes or removes a review', async () => {
  const review = await addReview();
  const other = await addReview();
  const before = await rows('reviews');
  const { token } = await verified(review);

  const extra = { review_id: other, review: other, status: 'removed', action: 'delete', removal_reason: 'names' };
  expect(await send(token, 'We are sorry.', extra)).toBe(201);
  const complaint = { facility: HOME, from_facility: true, object_type: 'review', object_id: String(other), reason: 'names' };
  const request = new Request('https://example.test/api/reports', {
    method: 'POST',
    body: JSON.stringify({ ...complaint, 'cf-turnstile-response': 'good' }),
  });
  expect(((await report({ request } as unknown as APIContext)) as Response).status).toBe(201);

  expect(await rows<FacilityReplyRow>('facility_replies')).toMatchObject([{ review_id: review }]);
  expect(await rows('reviews')).toEqual(before);
  expect(await rows('suppressions')).toEqual([]);
  expect(Object.keys(replyRoute)).toEqual(['POST']);
});

test('a facility never gets a link to a review its page doesn’t show', async () => {
  const shown = await addReview();
  const { id, token } = await verified(shown);
  for (const review of [await addReview('held_checks'), await addReview('published', 'f-other')]) {
    expect((await admin({ action: 'send', id, review: String(review) })).result).toBe('no_review');
  }
  expect(await openReplyLink(token)).toMatchObject({ review: { id: shown } });

  // A small home with too few reports shows none, so a link sent earlier stops working.
  await savePage(6);
  expect(await openReplyLink(token)).toBeNull();
  expect(await send(token, 'We are sorry.')).toBe(410);
  expect((await admin({ action: 'send', id, review: String(shown) })).result).toBe('no_review');
});

test('revoking a contact stops the links already sent', async () => {
  const review = await addReview();
  const { id, token } = await verified(review);
  expect((await admin({ action: 'revoke', id })).result).toBe('revoked');
  expect(await send(token, 'We are sorry.')).toBe(410);
  expect((await admin({ action: 'send', id, review: String(review) })).result).toBe('not_verified');
  expect(await rows('facility_replies')).toEqual([]);
});

test('past the daily email cap nobody is verified and no address is stored', async () => {
  const review = String(await addReview());
  const { id, code } = await add();
  await env.DB.prepare("UPDATE config SET value_json = '1' WHERE key = 'cap.emails'").run();
  expect((await admin({ action: 'verify', id, code, email: ANA, review })).result).toBe('email_cap');
  expect(await contact(id)).toMatchObject({ verified_at: null, email_id: null });
  expect(await rows('users_emails')).toEqual([]);
});
