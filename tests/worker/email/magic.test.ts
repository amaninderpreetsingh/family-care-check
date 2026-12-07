import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { issueMagicLink, peekMagicLink, redeemMagicLink, saveEmail } from '../../../src/lib/auth/magic';
import { decryptEmail, emailSchema } from '../../../src/lib/crypto/email';
import { env } from '../../../src/lib/env';
import type { DevOutboxRow, EmailRow } from '../../../src/lib/models/app';

const NOON = new Date('2026-12-06T12:00:00.000Z');
const after = (ms: number) => new Date(NOON.getTime() + ms);
const MARY = emailSchema.parse('mary.jones@example.com');
// printf mary.jones@example.com | openssl dgst -sha256 -hmac local-placeholder-pepper
const MARY_HMAC = 'ecd1ceee5ceb250cc90139895d5d506e1a608823ed536c3c89eb9f9a68b75703';

const { FAKE_EXTERNALS, RESEND_API_KEY, EMAIL_HMAC_PEPPER, EMAIL_ENC_KEY } = env;
const rows = async <T>(table: string) => (await env.DB.prepare(`SELECT * FROM ${table}`).all<T>()).results;

/** Issues a share link at noon and returns the token from the email. */
async function issue(): Promise<string> {
  await issueMagicLink({ email: MARY, purpose: 'share', subjectId: 'sub-1' }, NOON);
  const text = await env.DB.prepare('SELECT text FROM dev_outbox ORDER BY id DESC').first<string>('text');
  return /\/api\/share\/verify\?t=(\S+)/.exec(text ?? '')?.[1] ?? '';
}

beforeEach(async () => {
  await env.DB.batch(['magic_tokens', 'users_emails', 'dev_outbox'].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
});
afterEach(() => {
  Object.assign(env, { FAKE_EXTERNALS, RESEND_API_KEY, EMAIL_HMAC_PEPPER, EMAIL_ENC_KEY });
  vi.unstubAllGlobals();
});

test('a link carries a 32-byte token, and the database has only its SHA-256 and the encrypted address', async () => {
  const token = await issue();
  expect(token).toMatch(/^[0-9a-f]{64}$/);

  const tokens = await rows('magic_tokens');
  expect(tokens).toEqual([
    expect.objectContaining({
      token_sha256: createHash('sha256').update(token).digest('hex'),
      purpose: 'share',
      subject_id: 'sub-1',
      expires_at: '2026-12-06T12:30:00.000Z',
      used_at: null,
    }),
  ]);
  const [person] = await rows<EmailRow>('users_emails');
  expect(person).toMatchObject({ email_hmac: MARY_HMAC, verified_at: null });
  expect(await decryptEmail(person?.email_ciphertext ?? '')).toBe('mary.jones@example.com');
  const stored = JSON.stringify([tokens, person]);
  expect(stored).not.toContain(token);
  expect(stored).not.toContain('mary.jones');

  const [sent] = await rows<DevOutboxRow>('dev_outbox');
  expect(sent?.to_email).toBe('mary.jones@example.com');
  expect(sent?.html).toContain(`href="${env.SITE_URL}/api/share/verify?t=${token}"`);
});

test('a link works once, even for two clicks at the same moment, and only for its own purpose', async () => {
  const token = await issue();
  expect(await redeemMagicLink(token, 'facility_reply', NOON)).toBeNull();
  expect(await peekMagicLink(token, 'share', NOON)).toMatchObject({ subject_id: 'sub-1' });

  const clicks = await Promise.all([1, 2, 3].map((ms) => redeemMagicLink(token, 'share', after(ms))));
  const [person] = await rows<EmailRow>('users_emails');
  expect(clicks.filter(Boolean)).toEqual([{ email_id: person?.id, subject_id: 'sub-1' }]);
  expect(person?.verified_at).toMatch(/^2026-12-06T12:00:00/);

  expect(await redeemMagicLink(token, 'share', after(1000))).toBeNull();
  expect(await peekMagicLink(token, 'share', after(1000))).toBeNull();
});

test('a link stops working at 30 minutes and leaves the email unverified', async () => {
  const late = await issue();
  expect(await peekMagicLink(late, 'share', after(30 * 60_000))).toBeNull();
  expect(await redeemMagicLink(late, 'share', after(30 * 60_000))).toBeNull();
  expect((await rows<EmailRow>('users_emails'))[0]?.verified_at).toBeNull();
  expect(await redeemMagicLink(late, 'share', after(30 * 60_000 - 1))).not.toBeNull();
});

test('one person stays one row however the address is typed, and a list of addresses is refused', async () => {
  const id = await saveEmail(MARY, NOON);
  const [first] = await rows<EmailRow>('users_emails');
  expect(await saveEmail(emailSchema.parse('  Mary.Jones@Example.COM '), NOON)).toBe(id);
  const people = await rows<EmailRow>('users_emails');
  expect(people).toHaveLength(1);
  // A fresh IV each time, so equal addresses never give equal ciphertext.
  expect(people[0]?.email_ciphertext).not.toBe(first?.email_ciphertext);

  for (const bad of ['a@example.com,b@example.com', 'A <a@example.com>', 'a@example.com\nBcc: b@example.com']) {
    expect(emailSchema.safeParse(bad).success).toBe(false);
  }
});

test('live email goes to Resend, not the outbox, and a failure never quotes the address', async () => {
  const resend = vi.fn<typeof fetch>(async () => Response.json({ id: '1' }));
  vi.stubGlobal('fetch', resend);
  Object.assign(env, { FAKE_EXTERNALS: undefined, RESEND_API_KEY: 'test-key' });
  const send = () => issueMagicLink({ email: MARY, purpose: 'facility_reply', subjectId: '7' }, NOON);
  await send();

  const [url, init] = resend.mock.calls[0] ?? [];
  expect(url).toBe('https://api.resend.com/emails');
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-key');
  expect(JSON.parse(String(init?.body))).toMatchObject({
    from: 'Family Care Check <no-reply@mail.familycarecheck.com>',
    to: ['mary.jones@example.com'],
    text: expect.stringMatching(/\/facility-reply\/[0-9a-f]{64}\n/),
  });
  expect(await rows('dev_outbox')).toEqual([]);

  resend.mockResolvedValueOnce(Response.json({ message: 'Invalid to: mary.jones@example.com' }, { status: 422 }));
  await expect(send()).rejects.toThrow(/^Resend: HTTP 422$/);
});

test('a missing pepper or a short key stops everything before it is stored', async () => {
  env.EMAIL_HMAC_PEPPER = '';
  await expect(issue()).rejects.toThrow('EMAIL_HMAC_PEPPER');
  Object.assign(env, { EMAIL_HMAC_PEPPER, EMAIL_ENC_KEY: btoa('only-16-bytes-ok') });
  await expect(issue()).rejects.toThrow('EMAIL_ENC_KEY');
  expect(await rows('users_emails')).toEqual([]);
  expect(await rows('dev_outbox')).toEqual([]);
});
