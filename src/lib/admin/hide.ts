// Hides one AI summary or review from the site, for /admin/spot-check and /admin/reports.
import { getFacilityBySlug } from '../db/pages';
import { env } from '../env';
import { itemOfKey, STATE_TEXT_LIKE, stateTextKey } from '../facility/state-text';
import type { RemovalReason, ReviewRow, SuppressionRow } from '../models/app';
import type { FacilityKind, FacilityPage } from '../models/pages';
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

/** Where an AI item's suppression is saved, and the slugs of the pages that show it. */
async function findItem(slug: string, itemId: string): Promise<{ target: Target; slugs: string[] } | null> {
  const page = await findPage(slug);
  if (!page) return null;
  const change = page.owner_change;
  const linked = change && (await getFacilityBySlug(change.other_slug));
  const other = linked?.found === 'page' ? linked.page : null;

  // A new license's page also shows the old license's reports. Saved under the license the report
  // is about, the item is hidden on both, and on any other license that followed the same old one.
  const license = page.record.rcfe_reports.find((report) => report.items.some(({ id }) => id === itemId))?.license;
  const { facility_id: facilityId } = other && license === change?.other_license ? other : page;
  return {
    target: { type: 'ai_item', facilityId, id: itemId },
    slugs: [page.slug, other?.slug, other?.owner_change?.other_slug].filter((slug) => slug !== undefined),
  };
}

/** Returns the slugs of the pages to purge, or null if there is nothing to hide. Check the reason first. */
export async function hideSummary(slug: string, itemId: string, reason: string): Promise<string[] | null> {
  const item = await findItem(slug, itemId);
  if (!item) return null;
  if (!(await isHidden(item.target))) await env.DB.batch(hide(item.target, reason));
  return item.slugs;
}

/** Also hides the state's own sentences for an item whose AI summary is already hidden. Returns the slugs to purge. */
export async function hideStateText(slug: string, itemId: string): Promise<string[] | 'gone' | 'not unpublished'> {
  const item = await findItem(slug, itemId);
  if (!item) return 'gone';
  if (!(await isHidden(item.target))) return 'not unpublished';
  const target = { ...item.target, id: stateTextKey(itemId) };
  // The line shown in its place says it had personal details, so that is the only reason.
  if (!(await isHidden(target))) await env.DB.batch(hide(target, 'personal_info'));
  return item.slugs;
}

/** Undoes hideStateText. `id` is the suppression's. The AI summary stays hidden. Returns the slugs to purge. */
export async function showStateText(id: number): Promise<string[] | 'gone'> {
  const row = await env.DB.prepare(
    "SELECT facility_id, object_id, reason, lifted_at FROM suppressions WHERE id = ? AND object_type = 'ai_item' AND object_id LIKE ?",
  )
    .bind(id, STATE_TEXT_LIKE)
    .first<Pick<SuppressionRow, 'facility_id' | 'object_id' | 'reason' | 'lifted_at'>>();
  if (!row) return 'gone';
  const { facility_id: facilityId, object_id: objectId, reason } = row;
  if (row.lifted_at === null) {
    await env.DB.batch([
      ownerLog({ objectType: 'ai_item', objectId, action: 'restored', facilityId, reason }),
      env.DB.prepare('UPDATE suppressions SET lifted_at = ? WHERE id = ? AND lifted_at IS NULL').bind(new Date().toISOString(), id),
    ]);
  }
  const slug = await env.PAGES.prepare('SELECT slug FROM facility_pages WHERE facility_id = ?').bind(facilityId).first<string>('slug');
  return (slug && (await findItem(slug, itemOfKey(objectId)))?.slugs) || [];
}

export interface HiddenStateText {
  /** The suppression's, for showStateText. */
  id: number;
  item: string;
  facility_id: string;
  created_at: string;
  /** null: its page is gone. */
  slug: string | null;
  name: string | null;
  kind: FacilityKind | null;
}

/** Every item whose state text is hidden now, newest first. */
export async function hiddenStateText(): Promise<HiddenStateText[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, object_id, facility_id, created_at FROM suppressions
     WHERE object_type = 'ai_item' AND lifted_at IS NULL AND object_id LIKE ? ORDER BY id DESC`,
  )
    .bind(STATE_TEXT_LIKE)
    .all<Pick<SuppressionRow, 'id' | 'object_id' | 'facility_id' | 'created_at'>>();
  const { results: pages } = await env.PAGES.prepare(
    'SELECT facility_id, slug, name, kind FROM facility_pages WHERE facility_id IN (SELECT value FROM json_each(?))',
  )
    .bind(JSON.stringify(results.map((r) => r.facility_id)))
    .all<{ facility_id: string; slug: string; name: string; kind: FacilityKind }>();
  return results.map(({ object_id, ...row }) => {
    const page = pages.find((p) => p.facility_id === row.facility_id);
    return { ...row, item: itemOfKey(object_id), slug: page?.slug ?? null, name: page?.name ?? null, kind: page?.kind ?? null };
  });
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
