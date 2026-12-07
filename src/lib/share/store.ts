import { saveEmail } from '../auth/magic';
import { type Email, hashEmail } from '../crypto/email';
import { env } from '../env';
import type { Submission } from './validate';

export interface Facility {
  facility_id: string;
  slug: string;
}

/** Also finds a facility by an old slug. */
export async function findFacility(slug: string): Promise<Facility | null> {
  return env.PAGES.prepare(
    `SELECT facility_id, slug FROM facility_pages
     WHERE slug = coalesce(
       (SELECT slug FROM facility_pages WHERE slug = ?1),
       (SELECT slug FROM facility_aliases WHERE alias = ?1))`,
  )
    .bind(slug)
    .first<Facility>();
}

function yearBefore(now: Date): string {
  const date = new Date(now);
  date.setUTCFullYear(date.getUTCFullYear() - 1);
  return date.toISOString();
}

interface NewSubmission extends Pick<Submission, 'review' | 'price'> {
  id: string;
  email: Email;
  facility: Facility;
  /** The photo's key in the PRIVATE bucket. */
  billKey: string | null;
}

/**
 * Saves the review and price as pending. False, and nothing saved, if this address has
 * a confirmed review of the facility from the last 12 months.
 *
 * Unconfirmed reviews don't count and are never replaced: anyone can type someone else's
 * address, and that must not block or delete the real review. So one address can have
 * several pending reviews of a facility. Confirming one must check the 12 months again.
 */
export async function storePending({ id, email, facility, review, price, billKey }: NewSubmission, now = new Date()): Promise<boolean> {
  // A removed review still counts. This runs before saveEmail(), which would undo a deletion.
  const reviewed = await env.DB.prepare(
    `SELECT 1 FROM reviews r JOIN users_emails u ON u.id = r.email_id
     WHERE u.email_hmac = ? AND r.facility_id = ? AND r.verified_at > ?`,
  )
    .bind(await hashEmail(email), facility.facility_id, yearBefore(now))
    .first();
  if (reviewed) return false;

  const shared = {
    submission_id: id,
    facility_id: facility.facility_id,
    facility_slug: facility.slug,
    email_id: await saveEmail(email, now),
    show_after: review.show_after,
    created_at: now.toISOString(),
  };
  const statements = [insert('reviews', { ...shared, ...review })];
  if (price && (billKey || Object.values(price).some((value) => value !== null))) {
    statements.push(insert('price_reports', { ...shared, ...price, bill_r2_key: billKey }));
  }
  // One transaction.
  await env.DB.batch(statements);
  return true;
}

/** The column names come from our code, never from the form. */
function insert(table: 'reviews' | 'price_reports', row: Record<string, string | number | null>) {
  const columns = Object.keys(row);
  return env.DB.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).bind(
    ...Object.values(row),
  );
}

/** True if this submission still waits for this address to confirm it. */
export async function isPendingFor(submissionId: string, emailHmac: string): Promise<boolean> {
  const found = await env.DB.prepare(
    `SELECT 1 FROM reviews r JOIN users_emails u ON u.id = r.email_id
     WHERE r.submission_id = ? AND u.email_hmac = ? AND r.status = 'pending'`,
  )
    .bind(submissionId, emailHmac)
    .first();
  return found !== null;
}
