// Single-use email links. The token is only ever in the email: the database has its SHA-256.
//
//   const emailId = await saveEmail(email);     // for reviews.email_id and so on
//   await issueMagicLink({ email, purpose: 'share', subjectId: submissionId });
//   ...
//   const link = await redeemMagicLink(token, 'share');
//   if (!link) show LINK_EXPIRED
import { type Email, encryptEmail, hashEmail, toHex } from '../crypto/email';
import { sendEmail } from '../email/resend';
import { facilityReplyEmail, shareEmail } from '../email/templates';
import { env } from '../env';
import type { MagicTokenRow } from '../models/app';

const LIFETIME = 30 * 60 * 1000;

/** Saved plans have their own longer-lived token in saved_plans. */
type Purpose = Exclude<MagicTokenRow['purpose'], 'plan'>;
export type MagicLink = Pick<MagicTokenRow, 'email_id' | 'subject_id'>;

const LINKS = {
  share: { path: (token: string) => `/api/share/verify?t=${token}`, email: shareEmail },
  facility_reply: { path: (token: string) => `/facility-reply/${token}`, email: facilityReplyEmail },
} satisfies Record<Purpose, unknown>;

/** What to show for a used, expired or unknown link. One text for all, so it tells a guesser nothing. */
export const LINK_EXPIRED = {
  title: 'This link no longer works',
  text: 'Each link works once, for 30 minutes. If you already used it, you don’t need to do anything else. If not, ask for a new link.',
};

/** 32 random bytes as hex. Store only hashToken() of it. */
export const createToken = () => toHex(crypto.getRandomValues(new Uint8Array(32)));

export async function hashToken(token: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))));
}

/** Finds or adds the person and returns users_emails.id. Giving us the address again undoes an earlier deletion. */
export async function saveEmail(email: Email, now = new Date()): Promise<number> {
  const id = await env.DB.prepare(
    `INSERT INTO users_emails (email_hmac, email_ciphertext, last_active_at, created_at) VALUES (?1, ?2, ?3, ?3)
     ON CONFLICT (email_hmac) DO UPDATE
       SET email_ciphertext = excluded.email_ciphertext, last_active_at = excluded.last_active_at, deleted_at = NULL
     RETURNING id`,
  )
    .bind(await hashEmail(email), await encryptEmail(email), now.toISOString())
    .first<number>('id');
  if (id === null) throw new Error('users_emails: no row saved');
  return id;
}

/** Emails a new link. Throws if it couldn't be sent. Call guardRequest() first. */
export async function issueMagicLink(
  { email, purpose, subjectId }: { email: Email; purpose: Purpose; subjectId: string },
  now = new Date(),
): Promise<void> {
  const token = createToken();
  await env.DB.prepare(
    `INSERT INTO magic_tokens (token_sha256, email_id, purpose, subject_id, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      await hashToken(token),
      await saveEmail(email, now),
      purpose,
      subjectId,
      new Date(now.getTime() + LIFETIME).toISOString(),
      now.toISOString(),
    )
    .run();
  const link = LINKS[purpose];
  // SITE_URL, never the request's host: a forged Host header would send the token elsewhere.
  await sendEmail(email, link.email(new URL(link.path(token), env.SITE_URL)));
}

const USABLE = 'token_sha256 = ?1 AND purpose = ?2 AND used_at IS NULL AND expires_at > ?3';

/** Checks a link without using it up, so a page can show a form first and redeem the link when it is sent. */
export async function peekMagicLink(token: string, purpose: Purpose, now = new Date()): Promise<MagicLink | null> {
  return env.DB.prepare(`SELECT email_id, subject_id FROM magic_tokens WHERE ${USABLE}`)
    .bind(await hashToken(token), purpose, now.toISOString())
    .first<MagicLink>();
}

/** Uses up a link and marks its email address verified. Null means show LINK_EXPIRED. */
export async function redeemMagicLink(token: string, purpose: Purpose, now = new Date()): Promise<MagicLink | null> {
  const hash = await hashToken(token);
  const at = now.toISOString();
  // The token is checked and marked in one statement, so two clicks at once can't both win.
  const [used] = await env.DB.batch<MagicLink>([
    env.DB.prepare(`UPDATE magic_tokens SET used_at = ?3 WHERE ${USABLE} RETURNING email_id, subject_id`).bind(
      hash,
      purpose,
      at,
    ),
    env.DB.prepare(
      `UPDATE users_emails SET verified_at = coalesce(verified_at, ?2), last_active_at = ?2
       WHERE id = (SELECT email_id FROM magic_tokens WHERE token_sha256 = ?1 AND used_at = ?2)`,
    ).bind(hash, at),
  ]);
  return used?.results[0] ?? null;
}
