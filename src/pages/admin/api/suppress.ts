// "Unpublish" on /admin/spot-check: hides one AI summary or review from the site. The
// middleware checks Access, and Astro refuses form posts from other sites.
import type { APIRoute } from 'astro';
import { ownerLog } from '../../../lib/admin/modlog';
import { purgePages } from '../../../lib/admin/purge';
import { getFacilityBySlug } from '../../../lib/db/pages';
import { env } from '../../../lib/env';
import type { RemovalReason, ReviewRow, SuppressionRow } from '../../../lib/models/app';
import type { FacilityPage, SpotCheckItem } from '../../../lib/models/pages';
import { ITEM_REASONS, REVIEW_REASONS } from '../../../lib/reports/store';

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

async function findPage(slug: string): Promise<FacilityPage | null> {
  let result = await getFacilityBySlug(slug);
  if (result?.found === 'alias') result = await getFacilityBySlug(result.slug);
  return result?.found === 'page' ? result.page : null;
}

/** Returns the slugs of the pages to purge, or null if there is nothing to hide. */
async function hideSummary({ facility_slug, item_id }: SpotCheckItem, reason: string): Promise<string[] | null> {
  const page = await findPage(facility_slug);
  if (!page) return null;
  const change = page.owner_change;
  const linked = change && (await getFacilityBySlug(change.other_slug));
  const other = linked?.found === 'page' ? linked.page : null;

  // A new license's page also shows the old license's reports. Saved under the license the report
  // is about, the item is hidden on both, and on any other license that followed the same old one.
  const license = page.record.rcfe_reports.find((report) => report.items.some(({ id }) => id === item_id))?.license;
  const { facility_id: facilityId } = other && license === change?.other_license ? other : page;
  const target: Target = { type: 'ai_item', facilityId, id: item_id };
  if (!(await isHidden(target))) await env.DB.batch(hide(target, reason));
  return [page.slug, other?.slug, other?.owner_change?.other_slug].filter((slug) => slug !== undefined);
}

/** Like hideSummary. */
async function hideReview({ item_id }: SpotCheckItem, reason: string): Promise<string[] | null> {
  const review = await env.DB.prepare(
    `SELECT r.facility_id, r.facility_slug, p.id AS price_id
     FROM reviews r LEFT JOIN price_reports p ON p.submission_id = r.submission_id WHERE r.id = ?`,
  )
    .bind(Number(item_id))
    .first<Pick<ReviewRow, 'facility_id' | 'facility_slug'> & { price_id: number | null }>();
  if (!review) return null;

  const { facility_id: facilityId, facility_slug, price_id } = review;
  const target: Target = { type: 'review', facilityId, id: item_id };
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

export const POST: APIRoute = async ({ request, redirect }) => {
  const form = await request.formData().catch(() => null);
  const row = await env.PAGES.prepare('SELECT rowid AS n, json FROM spot_check_items WHERE id = ?')
    .bind(String(form?.get('id')))
    .first<{ n: number; json: string }>();
  if (!row) return new Response('Unknown item', { status: 404 });
  const item = JSON.parse(row.json) as SpotCheckItem;

  const back = (result: string) => {
    const page = String(Number(form?.get('page')) || 1);
    const query = new URLSearchParams({ day: item.sample_date, page, item: String(row.n), result });
    return redirect(`/admin/spot-check?${query}#item-${row.n}`, 303);
  };
  const reason = String(form?.get('reason'));
  if (!Object.hasOwn(HIDE_REASONS[item.kind], reason)) return back('no reason');

  const slugs = await (item.kind === 'summary' ? hideSummary(item, reason) : hideReview(item, reason));
  if (!slugs) return back('gone');
  // Also when it was hidden already, in case the last purge failed.
  return back(await purgePages(slugs.map((slug) => `/facility/${slug}`)));
};
