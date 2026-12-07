import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { emailSchema } from '../../../src/lib/crypto/email';
import { sendEmail } from '../../../src/lib/email/resend';
import { env } from '../../../src/lib/env';
import type { DevOutboxRow, PriceReportRow, ReviewRow } from '../../../src/lib/models/app';
import type { ShareDraft } from '../../../src/lib/store/session';
import { POST } from '../../../src/pages/api/share';

const MARY = 'mary.jones@example.com';
// printf mary.jones@example.com | openssl dgst -sha256 -hmac local-placeholder-pepper
const MARY_HMAC = 'ecd1ceee5ceb250cc90139895d5d506e1a608823ed536c3c89eb9f9a68b75703';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const { FAKE_EXTERNALS, RESEND_API_KEY } = env;

const DRAFT: Partial<ShareDraft> = {
  facility: { slug: 'oak-home', name: 'Oak Home', city: 'Foster City', kind: 'rcfe', capacity: 40 },
  relationship: 'family',
  insider: false,
  from_year: 2024,
  to_year: 'now',
  ratings: { care: 2, staff: 4, food: null },
  choose_again: 'no',
  price: { stay: 'memory_care', rate: { amount: 5250.1, per: 'month' }, last_increase: { amount: 5, unit: 'percent' } },
  review_text: 'The night shift was short of staff.',
  tip: '',
  show_as: 'anonymous',
  first_name: 'Maria',
  relation: 'daughter',
  publish: 'after_move_out',
};

let visitor = 0;
type Fields = Record<string, string | Blob>;

/** Each call comes from a new visitor unless `ip` is given. */
async function post(fields: Fields, ip = `198.51.100.${++visitor}`) {
  const form = new FormData();
  for (const [name, value] of Object.entries({ email: MARY, 'cf-turnstile-response': 'good', ...fields })) form.set(name, value);
  const encoded = new Response(form);
  const body = await encoded.arrayBuffer();
  const request = new Request('https://example.test/api/share', {
    method: 'POST',
    headers: {
      'Content-Type': encoded.headers.get('Content-Type')!,
      'Content-Length': String(body.byteLength),
      'CF-Connecting-IP': ip,
    },
    body,
  });
  const response = (await POST({ request } as Parameters<typeof POST>[0])) as Response;
  return { status: response.status, ...((await response.json()) as { submission_id?: string; error?: string; message?: string }) };
}
const submit = (fields: Fields = {}, changes: Partial<ShareDraft> = {}, ip?: string) =>
  post({ draft: JSON.stringify({ ...DRAFT, ...changes }), ...fields }, ip);

const rows = async <T>(table: string) => (await env.DB.prepare(`SELECT * FROM ${table}`).all<T>()).results;
const outbox = () => rows<DevOutboxRow>('dev_outbox');
const photos = async () => (await env.PRIVATE.list()).objects.map((object) => object.key);
const setConfig = (key: string, value: unknown) =>
  env.DB.prepare('UPDATE config SET value_json = ? WHERE key = ?').bind(JSON.stringify(value), key).run();
const confirm = (id: string | undefined, at: Date) =>
  env.DB.prepare("UPDATE reviews SET status = 'awaiting_checks', verified_at = ? WHERE submission_id = ?").bind(at.toISOString(), id).run();

beforeEach(async () => {
  const tables = ['rate_limits', 'magic_tokens', 'price_reports', 'reviews', 'users_emails', 'dev_outbox', 'disposable_domains', 'budget_counters'];
  await env.DB.batch(tables.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  await env.DB.prepare("INSERT INTO disposable_domains VALUES ('mailinator.com')").run();
  await env.PAGES.prepare(
    `INSERT INTO facility_pages (slug, facility_id, kind, scope, state, status, robots, name, city, data_changed_at, hash, card, model)
     VALUES ('oak-home', 'f-oak', 'rcfe', 'ca_full', 'ca', 'open', 'index', 'Oak Home', 'Foster City', '2026-12-03T00:00:00Z', 'h', '{}', x'00')
     ON CONFLICT DO NOTHING`,
  ).run();
  for (const key of await photos()) await env.PRIVATE.delete(key);
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).startsWith('https://api.resend.com/')) return new Response(null, { status: 429 });
      return Response.json({ success: JSON.parse(String(init?.body)).response === 'good' });
    }),
  );
});
afterEach(() => {
  Object.assign(env, { FAKE_EXTERNALS, RESEND_API_KEY });
  vi.unstubAllGlobals();
});

test('a review is stored pending with its price, the photo goes only to the private bucket, and a link is sent', async () => {
  const reply = await submit({ bill: new Blob([JPEG], { type: 'image/jpeg' }) });
  expect(reply).toEqual({ status: 200, submission_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  const id = reply.submission_id!;

  const reviews = await rows<ReviewRow>('reviews');
  expect(reviews).toEqual([
    expect.objectContaining({
      submission_id: id, facility_id: 'f-oak', facility_slug: 'oak-home', status: 'pending', verified_at: null,
      relationship: 'family_friend', from_year: 2024, to_year: null, ratings_json: '{"care":2,"staff":4}',
      would_choose_again: 'no', tip: null, display_name: null, show_after: '9999-12-31',
    }),
  ]);
  const prices = await rows<PriceReportRow>('price_reports');
  expect(prices).toEqual([
    expect.objectContaining({
      submission_id: id, status: 'pending', stay_type: 'memory_care', rate_cents: 525010, rate_period: 'month',
      last_increase: '5%', bill_r2_key: `bills/${id}.jpg`, bill_verified: 0, show_after: '9999-12-31',
    }),
  ]);
  expect(await photos()).toEqual([`bills/${id}.jpg`]);
  expect((await env.RAW.list()).objects).toEqual([]);

  expect(await outbox()).toEqual([expect.objectContaining({ to_email: MARY, text: expect.stringContaining('/api/share/verify?t=') })]);
  expect(await rows('magic_tokens')).toEqual([expect.objectContaining({ subject_id: id, purpose: 'share' })]);
  const limits = await rows('rate_limits');
  expect(limits).toContainEqual(expect.objectContaining({ bucket: 'share.email', key: MARY_HMAC }));
  expect(JSON.stringify([reviews, prices, limits])).not.toContain('mary.jones');
});

test('a bot, a bad or throwaway address, an insider, a bad draft or a file that is not a JPEG stores and sends nothing', async () => {
  const error = async (reply: ReturnType<typeof submit>) => (await reply).error;
  expect(await error(submit({ 'cf-turnstile-response': 'bad' }))).toBe('turnstile');
  expect(await error(submit({ email: 'mary@' }))).toBe('email');
  for (const email of ['a@mailinator.com', 'a@x.y.Mailinator.com']) expect(await error(submit({ email })), email).toBe('disposable_email');
  expect(await error(submit({}, { insider: true }))).toBe('insider');
  expect(await error(submit({}, { relationship: 'former_staff', to_year: 'now' }))).toBe('insider');
  expect(await error(submit({}, { review_text: ' ' }))).toBe('invalid');
  expect(await error(submit({}, { facility: { ...DRAFT.facility!, slug: 'no-such-home' } }))).toBe('invalid');
  expect(await error(submit({ bill: new Blob(['<html>'], { type: 'image/jpeg' }) }))).toBe('photo');

  for (const table of ['reviews', 'price_reports', 'users_emails', 'dev_outbox']) expect(await rows(table), table).toEqual([]);
  expect(await photos()).toEqual([]);
  // Only the last two labels and up count: notmailinator.com is someone else's.
  expect(await submit({ email: 'a@notmailinator.com' })).toMatchObject({ status: 200 });
});

test('the 6th try from one visitor and the 4th for one address are refused', async () => {
  for (let i = 0; i < 5; i++) expect((await submit({ email: `p${i}@example.com` }, {}, '203.0.113.9')).status).toBe(200);
  expect(await submit({ email: 'p5@example.com' }, {}, '203.0.113.9')).toMatchObject({ status: 429, error: 'rate_limited' });
  for (let i = 0; i < 3; i++) expect((await submit()).status).toBe(200);
  expect(await submit()).toMatchObject({ status: 429, error: 'rate_limited' });
});

test('a second review within 12 months is not stored, and only the inbox is told', async () => {
  const bill = new Blob([JPEG], { type: 'image/jpeg' });
  const first = await submit();
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
  await confirm(first.submission_id, daysAgo(360));
  const second = await submit({ bill });
  // The same reply as for a new review.
  expect(second).toEqual({ status: 200, submission_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  expect((await rows<ReviewRow>('reviews')).map((row) => row.submission_id)).toEqual([first.submission_id]);
  const [, notice] = await outbox();
  expect(notice).toMatchObject({ to_email: MARY, subject: 'You already sent a review of this place' });
  expect(notice?.text).not.toMatch(/verify|Oak/);
  await vi.waitFor(async () => expect(await photos()).toEqual([]));

  await confirm(first.submission_id, daysAgo(370));
  await submit();
  expect(await rows('reviews')).toHaveLength(2);
});

test('someone else typing the address leaves the first review, its photo and its link alone', async () => {
  const first = await submit({ bill: new Blob([JPEG], { type: 'image/jpeg' }) });
  const other = await submit({}, { price: null, review_text: 'Best home ever.' });
  const ids = [first.submission_id, other.submission_id].sort();
  expect((await rows<ReviewRow>('reviews')).map((row) => row.submission_id).sort()).toEqual(ids);
  expect((await rows<{ subject_id: string }>('magic_tokens')).map((row) => row.subject_id).sort()).toEqual(ids);
  expect(await rows('price_reports')).toEqual([expect.objectContaining({ submission_id: first.submission_id })]);
  expect(await photos()).toEqual([`bills/${first.submission_id}.jpg`]);
});

test('the link is sent again only to the address that wrote the review, with the same reply for any other', async () => {
  const { submission_id } = await submit();
  const again = { submission_id: submission_id! };
  const wrong = await post({ ...again, email: 'someone.else@example.com' });
  const right = await post(again);
  expect(wrong).toEqual({ status: 200, submission_id });
  expect(right).toEqual(wrong);
  await vi.waitFor(async () => expect(await outbox()).toHaveLength(2));

  await confirm(submission_id, new Date());
  expect(await post(again)).toEqual(wrong);
  // Give a wrong send time to show up.
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect((await outbox()).map((email) => email.to_email)).toEqual([MARY, MARY]);
  // All four requests used one email of the daily cap, or the cap would show who has a review.
  expect(await env.DB.prepare("SELECT count FROM budget_counters WHERE feature = 'emails'").first('count')).toBe(4);
});

test('when the email can’t be sent, the reply says so', async () => {
  Object.assign(env, { FAKE_EXTERNALS: undefined, RESEND_API_KEY: 'test-key' });
  expect(await submit()).toEqual({ status: 502, error: 'email_failed', message: 'We couldn’t send the email. Try again later.' });
});

test('past the daily email cap nothing is stored or sent, and the owner gets one alert, which counts', async () => {
  await setConfig('cap.emails', 5);
  const { submission_id } = await submit();
  const message = { subject: 'Hello', text: 'Hello', html: 'Hello' };
  const sends = await Promise.allSettled(Array.from({ length: 6 }, () => sendEmail(emailSchema.parse('p@example.com'), message)));
  expect(sends.filter((send) => send.status === 'fulfilled')).toHaveLength(3);

  const refused = { status: 503, error: 'email_cap', message: 'We can’t send emails right now. Please try again tomorrow.' };
  expect(await submit({ bill: new Blob([JPEG]) })).toEqual(refused);
  expect(await post({ submission_id: submission_id! })).toEqual(refused);
  expect(await rows('reviews')).toHaveLength(1);
  expect(await photos()).toEqual([]);
  await vi.waitFor(async () => expect(await outbox()).toHaveLength(5));
  expect((await outbox()).filter((email) => email.to_email === 'data@familycarecheck.com')).toHaveLength(1);
  await setConfig('cap.emails', 80);
});

test('a photo that would pass the storage cap is refused, and the space left never shows who has a review', async () => {
  const bill = new Blob([JPEG], { type: 'image/jpeg' });
  const stored = () => env.DB.prepare('SELECT bytes FROM stored_bytes').first('bytes');
  await env.DB.prepare('UPDATE stored_bytes SET bytes = ?').bind(8_000_000_000 - 2 * JPEG.length).run();
  const { submission_id } = await submit({ bill });
  await confirm(submission_id, new Date());
  // A second review within 12 months: its photo is deleted, but the space stays taken until the nightly count.
  await submit({ bill });
  await vi.waitFor(async () => expect(await photos()).toHaveLength(1));
  expect(await submit({ bill, email: 'p2@example.com' })).toEqual({
    status: 503,
    error: 'photo_storage',
    message: 'We can’t take photos right now. You can send your review without it.',
  });
  expect(await stored()).toBe(8_000_000_000);
  expect(await submit({ email: 'p2@example.com' })).toMatchObject({ status: 200 });
  await env.DB.prepare('UPDATE stored_bytes SET bytes = 0').run();
});

test('a slow photo upload does not use up the minimum reply time', async () => {
  Object.assign(env, { FAKE_EXTERNALS: undefined, RESEND_API_KEY: 'test-key' });
  let uploaded = 0;
  const put = env.PRIVATE.put.bind(env.PRIVATE);
  const slow = vi.spyOn(env.PRIVATE, 'put').mockImplementation((async (...args: Parameters<typeof put>) => {
    const object = await put(...args);
    await new Promise((resolve) => setTimeout(resolve, 300));
    uploaded = Date.now();
    return object;
  }) as typeof put);
  await submit({ bill: new Blob([JPEG]) });
  expect(Date.now() - uploaded).toBeGreaterThanOrEqual(1490);
  slow.mockRestore();
});
