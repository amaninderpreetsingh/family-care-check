// Facility replies. The owner proves who a contact is, then emails them links:
//
//   1. The owner adds the person and gets a code.
//   2. The owner calls the public phone number on the state record and reads the code to them.
//   3. They email the code to us. The owner enters it with the address it came from.
//   4. That address gets a link to reply to one review.
//
// A reply waits for the review_checks job, like a review. Nothing here changes a review.
import { findPage } from './admin/hide';
import { ownerLog } from './admin/modlog';
import { hashToken, issueMagicLink, peekMagicLink, redeemMagicLink, saveEmail } from './auth/magic';
import { decryptEmail, type Email } from './crypto/email';
import { getFacilityReviews, type PublicReview } from './db/reviews-read';
import { EmailCapError } from './email/resend';
import { env } from './env';
import { canSendEmail } from './guards/limits';
import type { FacilityContactRow } from './models/app';
import type { FacilityPage } from './models/pages';
import { reportError } from './observability/sentry';

export const MAX_REPLY = 2000;
/** Long enough for an email that the owner reads after a weekend. */
export const CODE_DAYS = 7;

/**
 * The reviews a facility can still reply to. Only ones its page shows: a link to any other
 * would tell the facility about a review that is hidden to protect the family.
 */
export async function openReviews(page: FacilityPage | null, { facility_id }: Pick<FacilityContactRow, 'facility_id'>): Promise<PublicReview[]> {
  if (page?.facility_id !== facility_id) return [];
  const [{ reviews }, { results }] = await Promise.all([
    getFacilityReviews(facility_id, page.capacity),
    env.DB.prepare('SELECT f.review_id FROM facility_replies f JOIN reviews r ON r.id = f.review_id WHERE r.facility_id = ?')
      .bind(facility_id)
      .all<{ review_id: number }>(),
  ]);
  const replied = new Set(results.map(({ review_id }) => review_id));
  return reviews.filter(({ id }) => !replied.has(id));
}

export async function getContact(id: number): Promise<FacilityContactRow | null> {
  return env.DB.prepare('SELECT * FROM facility_contacts WHERE id = ?').bind(id).first<FacilityContactRow>();
}

export async function addContact({ facility_id, slug }: FacilityPage, name: string, role: string | null): Promise<number> {
  const added = await env.DB.prepare(
    'INSERT INTO facility_contacts (facility_id, facility_slug, contact_name, contact_role) VALUES (?, ?, ?, ?)',
  )
    .bind(facility_id, slug, name, role)
    .run();
  return added.meta.last_row_id;
}

const hashCode = (id: number, code: string) => hashToken(`${id}.${code}`);

/** A new 6-digit code, which replaces the last one. Null if the contact isn't waiting for one. */
export async function newCode(id: number, now = new Date()): Promise<string | null> {
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).padStart(6, '0');
  const saved = await env.DB.prepare(
    `UPDATE facility_contacts SET code_sha256 = ?, code_expires_at = ?
     WHERE id = ? AND verified_at IS NULL AND revoked_at IS NULL RETURNING id`,
  )
    .bind(await hashCode(id, code), new Date(now.getTime() + CODE_DAYS * 86_400_000).toISOString(), id)
    .first();
  return saved && code;
}

/** True if the contact is waiting for this code and it hasn't expired. */
export async function isCode(contact: FacilityContactRow, code: string, now = new Date()): Promise<boolean> {
  const { id, verified_at, revoked_at, code_sha256, code_expires_at } = contact;
  if (verified_at || revoked_at || !code_expires_at || code_expires_at <= now.toISOString()) return false;
  return code_sha256 === (await hashCode(id, code));
}

type SendResult = 'sent' | 'not_verified' | 'no_review' | 'email_cap' | 'email_failed';

/** Verifies the contact, then emails the first link. With no review to reply to, it only verifies. */
export async function verifyContact(
  contact: FacilityContactRow,
  { code, email, reviewId }: { code: string; email: Email; reviewId: number },
): Promise<SendResult | 'verified' | 'wrong_code'> {
  if (!(await isCode(contact, code))) return 'wrong_code';
  const open = await openReviews(await findPage(contact.facility_slug), contact);
  if (open.length > 0) {
    if (!open.some(({ id }) => id === reviewId)) return 'no_review';
    if (!(await canSendEmail())) return 'email_cap';
  }
  const emailId = await saveEmail(email);
  await env.DB.batch([
    ownerLog({ objectType: 'facility_contact', objectId: String(contact.id), action: 'verified', facilityId: contact.facility_id }),
    env.DB.prepare(
      'UPDATE facility_contacts SET verified_at = ?, email_id = ?, code_sha256 = NULL, code_expires_at = NULL WHERE id = ?',
    ).bind(new Date().toISOString(), emailId, contact.id),
  ]);
  return open.length > 0 ? sendLink(contact.id, reviewId) : 'verified';
}

/** Emails a verified contact a link to reply to one review. */
export async function sendLink(contactId: number, reviewId: number): Promise<SendResult> {
  const contact = await getContact(contactId);
  if (!contact?.verified_at || contact.revoked_at) return 'not_verified';
  const address = await env.DB.prepare('SELECT email_ciphertext FROM users_emails WHERE id = ?')
    .bind(contact.email_id)
    .first<string>('email_ciphertext');
  // They asked us to delete their address.
  if (!address) return 'not_verified';
  const open = await openReviews(await findPage(contact.facility_slug), contact);
  if (!open.some(({ id }) => id === reviewId)) return 'no_review';
  if (!(await canSendEmail())) return 'email_cap';
  try {
    await issueMagicLink({ email: await decryptEmail(address), purpose: 'facility_reply', subjectId: `${contactId}:${reviewId}` });
  } catch (error) {
    if (error instanceof EmailCapError) return 'email_cap';
    reportError(error, { method: 'POST', route: '/admin/api/contacts' });
    return 'email_failed';
  }
  await ownerLog({
    objectType: 'facility_contact',
    objectId: String(contactId),
    action: 'link_sent',
    facilityId: contact.facility_id,
    details: { review_id: reviewId },
  }).run();
  return 'sent';
}

/** Also stops the links already sent. */
export async function revokeContact({ id, facility_id, revoked_at }: FacilityContactRow): Promise<void> {
  if (revoked_at) return;
  await env.DB.batch([
    ownerLog({ objectType: 'facility_contact', objectId: String(id), action: 'revoked', facilityId: facility_id }),
    env.DB.prepare('UPDATE facility_contacts SET revoked_at = ? WHERE id = ?').bind(new Date().toISOString(), id),
  ]);
}

/** What a link opens, without using it up. Null means show LINK_EXPIRED. */
export async function openReplyLink(token: string): Promise<{ contactId: number; page: FacilityPage; review: PublicReview } | null> {
  const link = await peekMagicLink(token, 'facility_reply');
  if (!link) return null;
  const [contactId, reviewId] = link.subject_id.split(':').map(Number);
  const contact = contactId ? await getContact(contactId) : null;
  if (!contact?.verified_at || contact.revoked_at || contact.email_id !== link.email_id) return null;
  const page = await findPage(contact.facility_slug);
  const review = (await openReviews(page, contact)).find(({ id }) => id === reviewId);
  return page && review ? { contactId: contact.id, page, review } : null;
}

/** What this link's contact already replied to its review. Also for a used link, until the nightly job deletes it. */
export async function savedReply(token: string): Promise<string | null> {
  return env.DB.prepare(
    `SELECT f.body FROM magic_tokens t JOIN facility_replies f ON t.subject_id = f.contact_id || ':' || f.review_id
     WHERE t.token_sha256 = ? AND t.purpose = 'facility_reply'`,
  )
    .bind(await hashToken(token))
    .first<string>('body');
}

/**
 * Saves the reply for the checks. False if the link no longer works or the review has another reply.
 * Sending the same words again is fine: the first answer may have been lost on the way.
 */
export async function saveReply(token: string, body: string): Promise<boolean> {
  const link = await openReplyLink(token);
  if (!link) return (await savedReply(token)) === body;
  // review_id is unique, so of two replies sent at once only one is saved.
  const saved = await env.DB.prepare(
    'INSERT INTO facility_replies (review_id, contact_id, body) VALUES (?, ?, ?) ON CONFLICT (review_id) DO NOTHING RETURNING id',
  )
    .bind(link.review.id, link.contactId, body)
    .first();
  // Used up last, so if saving fails they can press Send again.
  if (!saved) return (await savedReply(token)) === body;
  await redeemMagicLink(token, 'facility_reply');
  return true;
}
