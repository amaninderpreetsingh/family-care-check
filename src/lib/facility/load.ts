// Everything /facility/{slug} shows: the published page, then our reviews and any hidden AI text.
import { getFacilityBySlug } from '../db/pages';
import { type FacilityReviews, getFacilityReviews } from '../db/reviews-read';
import { env } from '../env';
import type { Anchor, FacilityKind, FacilityPage } from '../models/pages';
import { hiddenItems } from './state-text';

export type LoadedFacility =
  /** suppressed: ids of findings and report items whose AI text must not show, and the stateTextKey() of those whose state text must not either. */
  | { found: 'page'; page: FacilityPage; reviews: FacilityReviews; suppressed: string[] }
  | { found: 'alias'; slug: string };

/** The full-record sections each kind of home has. */
const RECORD: Record<FacilityKind, Anchor[]> = {
  snf: ['r-inspect', 'r-fines', 'r-complaints', 'r-staff', 'r-rehab', 'r-money', 'r-owner'],
  rcfe: ['r-complaints', 'r-reports', 'r-license'],
};

/** After a license change both pages show the old license's reports, so text hidden on one is hidden on the other. */
async function suppressedItems({ facility_id, owner_change, record }: FacilityPage): Promise<string[]> {
  const other =
    owner_change &&
    (await env.PAGES.prepare('SELECT facility_id FROM facility_pages WHERE slug = ?')
      .bind(owner_change.other_slug)
      .first<string>('facility_id'));
  const { results } = await env.DB.prepare(
    "SELECT object_id FROM suppressions WHERE facility_id IN (?, ?) AND object_type = 'ai_item' AND lifted_at IS NULL",
  )
    .bind(facility_id, other ?? facility_id)
    .all<{ object_id: string }>();
  return hiddenItems(results.map((r) => r.object_id), record);
}

/** null: no such place. A database error is thrown, so it becomes a 500 and is never cached. */
export async function loadFacility(slug: string): Promise<LoadedFacility | null> {
  const result = await getFacilityBySlug(slug);
  if (result?.found !== 'page') return result;

  const { page } = result;
  const [reviews, suppressed] = await Promise.all([
    getFacilityReviews(page.facility_id, page.capacity),
    suppressedItems(page),
  ]);
  // "3 things to know" may point to a section this home's page doesn't have.
  const sections = RECORD[page.kind].filter((id) => id !== 'r-money' || page.scope === 'ca_full');
  // Its text may repeat an item's AI summary, so it goes when that is hidden.
  const items = [...page.record.inspections.flatMap((i) => i.findings), ...page.record.rcfe_reports.flatMap((r) => r.items)];
  const hidden = items.flatMap(({ id, plain }) => (plain && suppressed.includes(id) ? [plain] : []));
  const know = page.know.map((k) => ({
    ...k,
    text: hidden.some((plain) => k.text?.includes(plain)) ? null : k.text,
    anchor: k.anchor.startsWith('r-') && !sections.includes(k.anchor) ? ('report-card' as const) : k.anchor,
  }));
  return { found: 'page', page: { ...page, know }, reviews, suppressed };
}
