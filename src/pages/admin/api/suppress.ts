// "Unpublish" on /admin/spot-check: hides one AI summary or review from the site. Also hides and
// restores the state's own text for a hidden summary, there and on /admin/reports. The middleware
// checks Access, and Astro refuses form posts from other sites.
import type { APIRoute } from 'astro';
import { HIDE_REASONS, hideReview, hideStateText, hideSummary, showStateText } from '../../../lib/admin/hide';
import { purgePages } from '../../../lib/admin/purge';
import { env } from '../../../lib/env';
import type { ReportRow } from '../../../lib/models/app';
import type { SpotCheckItem } from '../../../lib/models/pages';

export { HIDE_REASONS };

const purge = (slugs: string[]) => purgePages(slugs.map((slug) => `/facility/${slug}`));

/** Without a spot-check id, the form is on /admin/reports. */
async function fromReports(form: FormData, action: string): Promise<string | null> {
  const report = Number(form.get('report'));
  const query = new URLSearchParams({ did: action });
  let slugs: string[] | string;
  if (action === 'show-state-text') {
    slugs = await showStateText(Number(form.get('hidden')));
  } else {
    const row = await env.DB.prepare("SELECT facility_slug, object_id FROM reports WHERE id = ? AND object_type = 'ai_item'")
      .bind(report)
      .first<Pick<ReportRow, 'facility_slug' | 'object_id'>>();
    if (!row?.facility_slug || !row.object_id) return null;
    slugs = await hideStateText(row.facility_slug, row.object_id);
    query.set('item', String(report));
  }
  query.set('result', typeof slugs === 'string' ? slugs : await purge(slugs));
  return `/admin/reports?${query}`;
}

export const POST: APIRoute = async ({ request, redirect }) => {
  const form = await request.formData().catch(() => null);
  const action = form?.get('action');
  const stateText = action === 'hide-state-text' || action === 'show-state-text' ? action : null;
  if (form && stateText && !form.has('id')) {
    const location = await fromReports(form, stateText);
    return location ? redirect(location, 303) : new Response('Unknown report', { status: 404 });
  }
  const row = await env.PAGES.prepare('SELECT rowid AS n, json FROM spot_check_items WHERE id = ?')
    .bind(String(form?.get('id')))
    .first<{ n: number; json: string }>();
  if (!row) return new Response('Unknown item', { status: 404 });
  const item = JSON.parse(row.json) as SpotCheckItem;

  const back = (result: string) => {
    const page = String(Number(form?.get('page')) || 1);
    const query = new URLSearchParams({ day: item.sample_date, page, item: String(row.n), result });
    if (stateText) query.set('did', stateText);
    return redirect(`/admin/spot-check?${query}#item-${row.n}`, 303);
  };
  if (stateText) {
    if (item.kind !== 'summary') return new Response('Not a summary', { status: 400 });
    const slugs = await (stateText === 'hide-state-text' ? hideStateText(item.facility_slug, item.item_id) : showStateText(Number(form?.get('hidden'))));
    return back(typeof slugs === 'string' ? slugs : await purge(slugs));
  }
  const reason = String(form?.get('reason'));
  if (!Object.hasOwn(HIDE_REASONS[item.kind], reason)) return back('no reason');

  const slugs = await (item.kind === 'summary' ? hideSummary(item.facility_slug, item.item_id, reason) : hideReview(item.item_id, reason));
  if (!slugs) return back('gone');
  // Also when it was hidden already, in case the last purge failed.
  return back(await purge(slugs));
};
