// "Unpublish" on /admin/spot-check: hides one AI summary or review from the site. The
// middleware checks Access, and Astro refuses form posts from other sites.
import type { APIRoute } from 'astro';
import { HIDE_REASONS, hideReview, hideSummary } from '../../../lib/admin/hide';
import { purgePages } from '../../../lib/admin/purge';
import { env } from '../../../lib/env';
import type { SpotCheckItem } from '../../../lib/models/pages';

export { HIDE_REASONS };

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

  const slugs = await (item.kind === 'summary' ? hideSummary(item.facility_slug, item.item_id, reason) : hideReview(item.item_id, reason));
  if (!slugs) return back('gone');
  // Also when it was hidden already, in case the last purge failed.
  return back(await purgePages(slugs.map((slug) => `/facility/${slug}`)));
};
