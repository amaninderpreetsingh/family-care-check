import { beforeEach, expect, test } from 'vitest';
import { hashToken, issueMagicLink, saveEmail } from '../../../src/lib/auth/magic';
import { emailSchema } from '../../../src/lib/crypto/email';
import { env } from '../../../src/lib/env';
import { GET, POST } from '../../../src/pages/api/share/verify';

const MARY = 'mary.jones@example.com';
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

interface Row {
  status: string;
  verified_at: string | null;
  published_at: string | null;
}
const read = (table: 'reviews' | 'price_reports', id: string) =>
  env.DB.prepare(`SELECT status, verified_at, published_at FROM ${table} WHERE submission_id = ?`).bind(id).first<Row>();
const status = async (id: string) => (await read('reviews', id))?.status;

async function add(table: 'reviews' | 'price_reports', id: string, emailId: number | null, verifiedAt: string | null = null) {
  const [columns, values] = table === 'reviews' ? [', relationship, body', ", 'resident', 'The food was cold.'"] : ['', ''];
  await env.DB.prepare(
    `INSERT INTO ${table} (submission_id, facility_id, facility_slug, email_id, status, verified_at${columns})
     VALUES (?, 'f-oak', 'oak-home', ?, ?, ?${values})`,
  )
    .bind(id, emailId, verifiedAt ? 'published' : 'pending', verifiedAt)
    .run();
}

/** Adds a pending review and price. Returns the token from the email. */
async function submit(id: string, address = `${id}@example.com`) {
  const email = emailSchema.parse(address);
  const emailId = await saveEmail(email);
  await add('reviews', id, emailId);
  await add('price_reports', id, emailId);
  await issueMagicLink({ email, purpose: 'share', subjectId: id });
  const text = await env.DB.prepare('SELECT text FROM dev_outbox ORDER BY id DESC').first<string>('text');
  return /verify\?t=([0-9a-f]{64})/.exec(text!)![1]!;
}

/** Presses Confirm. Returns where it leads. */
async function confirm(token: string) {
  const request = new Request('https://example.test/api/share/verify', { method: 'POST', body: new URLSearchParams({ t: token }) });
  const response = (await POST({ request } as Parameters<typeof POST>[0])) as Response;
  expect(response.status).toBe(303);
  return response.headers.get('Location');
}

beforeEach(async () => {
  const tables = ['magic_tokens', 'price_reports', 'reviews', 'users_emails', 'dev_outbox'];
  await env.DB.batch(tables.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
});

test('opening the link changes nothing; Confirm sends the review and its price to the checks, not to the site', async () => {
  const token = await submit('s1');
  const url = new URL(`https://example.test/api/share/verify?t=${token}`);
  const opened = (await GET({ url } as Parameters<typeof GET>[0])) as Response;
  expect(opened.headers.get('Location')).toBe(`/share/verified?t=${token}`);
  expect(await read('reviews', 's1')).toEqual({ status: 'pending', verified_at: null, published_at: null });

  expect(await confirm(token)).toBe('/share/verified?done=confirmed');
  const confirmed = { status: 'awaiting_checks', verified_at: expect.any(String), published_at: null };
  expect(await read('reviews', 's1')).toEqual(confirmed);
  expect(await read('price_reports', 's1')).toEqual(confirmed);
  expect(await env.DB.prepare('SELECT verified_at FROM users_emails').first('verified_at')).not.toBeNull();
});

test('a used, expired or made-up link confirms nothing', async () => {
  const used = await submit('s1');
  await confirm(used);
  const expired = await submit('s2');
  await env.DB.prepare('UPDATE magic_tokens SET expires_at = ? WHERE token_sha256 = ?').bind(daysAgo(0), await hashToken(expired)).run();
  for (const token of [used, expired, 'f'.repeat(64), '']) expect(await confirm(token)).toBe('/share/verified?done=expired');
  expect(await status('s2')).toBe('pending');
});

test('if the review was saved but the link was not used up, Confirm works again and changes nothing', async () => {
  const token = await submit('s1');
  await confirm(token);
  const before = await read('reviews', 's1');
  await env.DB.prepare('UPDATE magic_tokens SET used_at = NULL').run();
  expect(await confirm(token)).toBe('/share/verified?done=confirmed');
  expect(await read('reviews', 's1')).toEqual(before);
});

test('one address confirms one review of a place in 12 months, even two at once, and a price follows its review', async () => {
  const tokens = [await submit('s1', MARY), await submit('s2', MARY)];
  const ends = await Promise.all(tokens.map(confirm));
  expect(ends.sort()).toEqual(['/share/verified?done=already', '/share/verified?done=confirmed']);
  for (const table of ['reviews', 'price_reports']) {
    const { results } = await env.DB.prepare(`SELECT status FROM ${table} ORDER BY status`).all();
    expect(results, table).toEqual([{ status: 'awaiting_checks' }, { status: 'pending' }]);
  }

  await env.DB.prepare('UPDATE reviews SET verified_at = ? WHERE verified_at IS NOT NULL').bind(daysAgo(370)).run();
  expect(await confirm(await submit('s3', MARY))).toBe('/share/verified?done=confirmed');
});

test('the 4th review in 24 hours is held with its price and logged, and unconfirmed ones don’t count', async () => {
  // 80 in 90 days is 0.9 a day, and 5 times that is 4.4. So only the 24-hour limit can hold the 4th.
  for (let i = 0; i < 80; i++) await add('reviews', `old${i}`, null, daysAgo(2 + i));
  for (let i = 0; i < 5; i++) await add('reviews', `unconfirmed${i}`, null);
  const ids = ['s1', 's2', 's3', 's4'];
  for (const id of ids) expect(await confirm(await submit(id))).toBe('/share/verified?done=confirmed');
  expect(await Promise.all(ids.map(status))).toEqual(['awaiting_checks', 'awaiting_checks', 'awaiting_checks', 'held_spike']);
  expect((await read('price_reports', 's4'))?.status).toBe('held_spike');

  const { results } = await env.DB.prepare(
    "SELECT object_type, facility_id, action FROM moderation_log WHERE actor = 'share_verify' ORDER BY object_type",
  ).all();
  expect(results).toEqual([
    { object_type: 'price_report', facility_id: 'f-oak', action: 'held_spike' },
    { object_type: 'review', facility_id: 'f-oak', action: 'held_spike' },
  ]);
});

test('with little history the 3rd in 24 hours is held, and a price without a review counts', async () => {
  await add('price_reports', 'price-only', null, daysAgo(0.5));
  for (const id of ['s1', 's2']) await confirm(await submit(id));
  expect(await Promise.all(['s1', 's2'].map(status))).toEqual(['awaiting_checks', 'held_spike']);
});
