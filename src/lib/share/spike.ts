// Sends a confirmed review to the checks, or holds it when its facility suddenly gets many.
import type { MagicLink } from '../auth/magic';
import { getConfig } from '../db/app';
import { env } from '../env';
import type { ReviewStatus } from '../models/app';

const DAY = 86_400_000;

/**
 * Marks the link's review and price confirmed. Nothing is published here: awaiting_checks waits
 * for the review_checks job, held_spike for the owner. Safe to call twice.
 *
 *   'confirmed'  now, or by an earlier call
 *   'already'    this address confirmed another review of the place in the last 12 months
 *   'expired'    the review is gone
 */
export async function confirmSubmission({ email_id, subject_id }: MagicLink, now = new Date()): Promise<'confirmed' | 'already' | 'expired'> {
  const spike = await getConfig('spike');
  const at = now.toISOString();
  const dayAgo = now.getTime() - DAY;

  // One transaction. The 12-month check and the count are in the same statement as the change,
  // so two links confirmed at once can't both pass. Only confirmed submissions count: anyone
  // can send forms, and that must not hold real reviews. The mean is of the days before the last 24 hours.
  const results = await env.DB.batch<{ status: ReviewStatus }>([
    env.DB.prepare(
      `WITH confirmed AS (
         SELECT submission_id, verified_at FROM reviews
         WHERE facility_id = (SELECT facility_id FROM reviews WHERE submission_id = ?1) AND verified_at > ?5
         UNION
         SELECT submission_id, verified_at FROM price_reports
         WHERE facility_id = (SELECT facility_id FROM reviews WHERE submission_id = ?1) AND verified_at > ?5
       ), counts AS (
         SELECT 1 + count(*) FILTER (WHERE verified_at > ?4) AS recent, count(*) FILTER (WHERE verified_at <= ?4) AS earlier
         FROM confirmed
       )
       UPDATE reviews SET verified_at = ?3, status = (
         SELECT iif(recent > ?6 OR (recent >= ?7 AND recent * ?9 > ?8 * earlier), 'held_spike', 'awaiting_checks') FROM counts)
       WHERE submission_id = ?1 AND email_id = ?2 AND status = 'pending' AND NOT EXISTS (
         SELECT 1 FROM reviews other
         WHERE other.email_id = ?2 AND other.facility_id = reviews.facility_id
           AND other.verified_at > strftime('%Y-%m-%dT%H:%M:%fZ', ?3, '-1 year'))`,
    ).bind(
      subject_id,
      email_id,
      at,
      new Date(dayAgo).toISOString(),
      new Date(dayAgo - spike.mean_days * DAY).toISOString(),
      spike.max_24h,
      spike.min_count,
      spike.mean_multiple,
      spike.mean_days,
    ),
    // The price goes wherever its review just went.
    env.DB.prepare(
      `UPDATE price_reports SET verified_at = r.verified_at, status = r.status FROM reviews r
       WHERE r.submission_id = ?1 AND r.email_id = ?2 AND r.verified_at = ?3
         AND price_reports.submission_id = ?1 AND price_reports.status = 'pending'`,
    ).bind(subject_id, email_id, at),
    env.DB.prepare(
      `INSERT INTO moderation_log (actor, object_type, object_id, facility_id, action)
       SELECT 'share_verify', type, CAST(id AS TEXT), facility_id, status FROM (
         SELECT 'review' AS type, id, facility_id, status, submission_id, verified_at FROM reviews
         UNION ALL
         SELECT 'price_report', id, facility_id, status, submission_id, verified_at FROM price_reports)
       WHERE submission_id = ?1 AND verified_at = ?2 AND status = 'held_spike'`,
    ).bind(subject_id, at),
    env.DB.prepare('SELECT status FROM reviews WHERE submission_id = ? AND email_id = ?').bind(subject_id, email_id),
  ]);
  const review = results.at(-1)?.results[0];
  if (!review) return 'expired';
  return review.status === 'pending' ? 'already' : 'confirmed';
}
