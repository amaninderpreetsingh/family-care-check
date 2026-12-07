// Hides one AI summary or review from the site, for /admin/spot-check and /admin/reports.
import { getFacilityBySlug } from '../db/pages';
import { env } from '../env';
import type { RemovalReason, ReviewRow, SuppressionRow } from '../models/app';
import type { FacilityPage } from '../models/pages';
import { ITEM_REASONS, REVIEW_REASONS } from '../reports/store';
import { ownerLog } from './modlog';

const { names, personal_info, health_details, threats_hate, profanity, spam_ads, wrong_place, duplicate, insider } = REVIEW_REASONS;

/** What the owner can pick. Being negative is not a reason to hide a review, so it has no "other". */
export const HIDE_REASONS = {
  summary: {
    summary_wrong: ITEM_REASONS.summary_wrong,
    wrong_place: ITEM_REASONS.wrong_place,
    personal_info: ITEM_REASONS.personal_info,
    other: ITEM_REASONS.other,
  },
  review: {
    names, personal_info, health_details, threats_hate, profanity, spam_ads, wrong_place, duplicate, insider,
    author_request: 'The writer asked us to',
  } satisfies Record<RemovalReason, string>,
};

/** With these the whole submission is bad, not just its words, so its price goes too. */
const PRICE_TOO: string[] = ['author_request', 'wrong_place', 'spam_ads', 'insider', 'duplicate'] satisfies RemovalReason[];

interface Target {
  type: SuppressionRow['object_type'];
  facilityId: string;
  id: string;
}

async function isHidden({ type, facilityId, id }: Target): Promise<boolean> {
  const row = await env.DB.prepare(
    'SELECT 1 FROM suppressions WHERE facility_id = ? AND object_type = ? AND object_id = ? AND lifted_at IS NULL',
  )
    .bind(facilityId, type, id)
    .first();
  return row !== null;
}

const hide = ({ type, facilityId, id }: Target, reason: string) => [
  ownerLog({ objectType: type, objectId: id, action: 'suppressed', facilityId, reason }),
  env.DB.prepare(
    'INSERT INTO suppressions (facility_id, object_type, object_id, reason) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
  ).bind(facilityId, type, id, reason),
];

/** Also finds a page by an old slug. */
export async function findPage(slug: string): Promise<FacilityPage | null> {
  let result = await getFacilityBySlug(slug);
  if (result?.found === 'alias') result = await getFacilityBySlug(result.slug);
  return result?.found === 'page' ? result.page : null;
}

/** Returns the slugs of the pages to purge, or null if there is nothing to hide. Check the reason first. */
export async function hideSummary(slug: string, itemId: string, reason: string): Promise<string[] | null> {
  const page = await findPage(slug);
  if (!page) return null;
  const change = page.owner_change;
  const linked = change && (await getFacilityBySlug(change.other_slug));
  const other = linked?.found === 'page' ? linked.page : null;

  // A new license's page also shows the old license's reports. Saved under the license the report
  // is about, the item is hidden on both, and on any other license that followed the same old one.
  const license = page.record.rcfe_reports.find((report) => report.items.some(({ id }) => id === itemId))?.license;
  const { facility_id: facilityId } = other && license === change?.other_license ? other : page;
  const target: Target = { type: 'ai_item', facilityId, id: itemId };
  if (!(await isHidden(target))) await env.DB.batch(hide(target, reason));
  return [page.slug, other?.slug, other?.owner_change?.other_slug].filter((slug) => slug !== undefined);
}

/** Like hideSummary. */
export async function hideReview(reviewId: string, reason: string): Promise<string[] | null> {
  const review = await env.DB.prepare(
    `SELECT r.facility_id, r.facility_slug, p.id AS price_id
     FROM reviews r LEFT JOIN price_reports p ON p.submission_id = r.submission_id WHERE r.id = ?`,
  )
    .bind(Number(reviewId))
    .first<Pick<ReviewRow, 'facility_id' | 'facility_slug'> & { price_id: number | null }>();
  if (!review) return null;

  const { facility_id: facilityId, facility_slug, price_id } = review;
  const target: Target = { type: 'review', facilityId, id: reviewId };
  if (!(await isHidden(target))) {
    const price = price_id !== null && PRICE_TOO.includes(reason);
    await env.DB.batch([
      ...hide(target, reason),
      ...(price ? hide({ type: 'price_report', facilityId, id: String(price_id) }, reason) : []),
      // It may quote the review. The Mac writes a new one.
      env.DB.prepare('DELETE FROM review_summaries WHERE facility_id = ?').bind(facilityId),
    ]);
  }
  return [(await findPage(facility_slug))?.slug ?? facility_slug];
}
