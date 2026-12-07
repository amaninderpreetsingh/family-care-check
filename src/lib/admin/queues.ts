// What people sent from /correction: the queues at /admin/reports and /admin/corrections,
// and the public list at /corrections. Everything they typed is unchecked.
import { env } from '../env';
import type { CorrectionRequestRow, ReportRow, ReviewRow, SuppressionRow } from '../models/app';
import type { FacilityKind, FacilityPage, SpotCheckItem } from '../models/pages';
import { findPage, HIDE_REASONS, hideReview, hideSummary, liveItems } from './hide';
import { ownerLog } from './modlog';
import { type PurgeResult, purgePages } from './purge';

const PER_PAGE = 25;
/** The newest ones at /corrections. Keeps the page light. */
export const MAX_PUBLIC = 200;
export const MAX_NOTE = 1000;

/** Trimmed, or null if it is empty, too long or has an email address. Log rows can't be erased. */
export function parseNote(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // Forms send a line break as two characters, but maxlength counts one.
  const note = value.replaceAll('\r\n', '\n').trim();
  return note === '' || note.length > MAX_NOTE || /\S@\S/.test(note) ? null : note;
}

const californiaDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
});
/** The date in California, for formatDate(). */
export const dayOf = (time: string) => californiaDay.format(new Date(time));

/** Each place by the slug it was saved with, which may be an old one. */
async function placesOf(slugs: (string | null)[]) {
  const { results } = await env.PAGES.prepare(
    `SELECT j.value AS slug, f.name, f.kind FROM json_each(?) j
       LEFT JOIN facility_aliases a ON a.alias = j.value
       JOIN facility_pages f ON f.slug = coalesce(a.slug, j.value)`,
  )
    .bind(JSON.stringify([...new Set(slugs.filter((slug) => slug !== null))]))
    .all<{ slug: string; name: string; kind: FacilityKind }>();
  return new Map(results.map((place) => [place.slug, place]));
}

// Reports ---------------------------------------------------------------------

type ReportedReview = Pick<ReviewRow, 'body' | 'tip' | 'display_name' | 'status'>;
export interface OpenReport extends ReportRow {
  name: string | null;
  /** The reported review as it is now. null: deleted, or not about a review. */
  review: ReportedReview | null;
  /** The reported AI text. null until the daily spot_check job has copied it. */
  summary: SpotCheckItem | null;
  /** Why it is already off the site. */
  hidden: string | null;
}

/** The oldest open reports, and how many are open in all. */
export async function openReports(): Promise<{ total: number; reports: OpenReport[] }> {
  const { results } = await env.DB.prepare(
    `SELECT p.*, count(*) OVER () AS total,
       (SELECT json_object('body', body, 'tip', tip, 'display_name', display_name, 'status', status)
         FROM reviews WHERE p.object_type = 'review' AND id = CAST(p.object_id AS INTEGER)) AS review_json
     FROM reports p WHERE p.status = 'open' ORDER BY p.created_at, p.id LIMIT ?`,
  )
    .bind(PER_PAGE)
    .all<ReportRow & { total: number; review_json: string | null }>();

  const ids = JSON.stringify(results.map((r) => r.object_id));
  const [places, { results: found }, { results: hidden }] = await Promise.all([
    placesOf(results.map((r) => r.facility_slug)),
    env.PAGES.prepare(
      `SELECT json FROM spot_check_items WHERE json ->> 'kind' = 'summary'
         AND json ->> 'item_id' IN (SELECT value FROM json_each(?)) ORDER BY sample_date DESC`,
    )
      .bind(ids)
      .all<{ json: string }>(),
    env.DB.prepare(
      `SELECT facility_id, object_type, object_id, reason FROM suppressions
       WHERE lifted_at IS NULL AND object_id IN (SELECT value FROM json_each(?))`,
    )
      .bind(ids)
      .all<Pick<SuppressionRow, 'facility_id' | 'object_type' | 'object_id' | 'reason'>>(),
  ]);
  const summaries = found.map(({ json }) => JSON.parse(json) as SpotCheckItem);
  return {
    total: results[0]?.total ?? 0,
    reports: results.map(({ total: _, review_json, ...report }) => {
      const place = places.get(report.facility_slug ?? '');
      const { object_type: type, object_id: id } = report;
      // An assisted living item can be hidden under either linked license. No other home has its id.
      const anyHome = type === 'ai_item' && place?.kind === 'rcfe';
      return {
        ...report,
        name: place?.name ?? null,
        review: review_json === null ? null : (JSON.parse(review_json) as ReportedReview),
        summary: (type === 'ai_item' && summaries.find((s) => s.item_id === id && s.facility_slug === report.facility_slug)) || null,
        hidden:
          hidden.find((h) => h.object_type === type && h.object_id === id && (anyHome || h.facility_id === report.facility_id))
            ?.reason ?? null,
      };
    }),
  };
}

/** The reasons the owner can remove it for. null: it can't be removed here. */
export function removalReasons(type: ReportRow['object_type']): Record<string, string> | null {
  if (type === 'review') return HIDE_REASONS.review;
  return type === 'ai_item' ? HIDE_REASONS.summary : null;
}

/** Anyone can send any item id, and the log keeps it for good, so only one that the page shows counts. */
function showsAiText({ record }: FacilityPage, itemId: string): boolean {
  const items = [...record.inspections.flatMap((i) => i.findings), ...record.rcfe_reports.flatMap((r) => r.items)];
  return items.some(({ id, check }) => id === itemId && check === 'passed');
}

type NotRemoved = 'gone' | 'state text only' | 'not found' | 'written again';

async function remove({ object_type, object_id, facility_slug }: ReportRow, reason: string, seen: string[]): Promise<string[] | NotRemoved> {
  if (!object_id) return 'gone';
  if (object_type === 'review') return (await hideReview(object_id, reason)) ?? 'gone';
  const page = facility_slug && (await findPage(facility_slug));
  if (!page) return 'gone';
  if (!showsAiText(page, object_id)) {
    const live = await liveItems(page.slug, object_id);
    if (!live) return 'not found';
    if (live.summaries.length === 0) return live.stateText ? 'state text only' : 'gone';
    // An AI summary's id comes from its words, so these are the words the owner read. (A complaint's comes from its sentence.)
    if (live.summaries.some(({ id }) => !seen.includes(id))) return 'written again';
  }
  return (await hideSummary(page.slug, object_id, reason)) ?? 'gone';
}

export type ReportResult = PurgeResult | NotRemoved | 'closed' | 'already closed' | 'no note' | 'no reason';

/** The new AI text for an open report whose item was written again. */
export async function writtenAgain(reportId: number) {
  const report = await env.DB.prepare("SELECT * FROM reports WHERE id = ? AND status = 'open' AND object_type = 'ai_item'")
    .bind(reportId)
    .first<ReportRow>();
  if (!report?.facility_slug || !report.object_id) return [];
  return (await liveItems(report.facility_slug, report.object_id))?.summaries ?? [];
}

/**
 * Closes a report. Without `removeFor` it removes nothing. Nothing changes after:
 *
 *   'already closed'
 *   'no note'         parseNote() refused the note
 *   'no reason'       the item can't be removed for that. A review needs a guideline reason
 *   'gone'            the item isn't on the site, and no other cites the same sentences
 *   'state text only' no AI item cites those sentences now, but the state's own words are on the site
 *   'not found'       the item isn't on the site, and we don't know which sentences it cited
 *   'written again'   other items cite the same sentences. `seen` must have their ids, from writtenAgain()
 */
export async function resolveReport(id: number, rawNote: unknown, removeFor: string | null, seen: string[] = []): Promise<ReportResult> {
  const report = await env.DB.prepare("SELECT * FROM reports WHERE id = ? AND status = 'open'").bind(id).first<ReportRow>();
  if (!report) return 'already closed';
  const note = parseNote(rawNote);
  if (note === null) return 'no note';

  let purged: PurgeResult | null = null;
  if (removeFor !== null) {
    const reasons = removalReasons(report.object_type);
    if (!reasons || !Object.hasOwn(reasons, removeFor)) return 'no reason';
    const slugs = await remove(report, removeFor, seen);
    if (typeof slugs === 'string') return slugs;
    // Before the report is closed: if that fails, the item is still off the site.
    purged = await purgePages(slugs.map((slug) => `/facility/${slug}`));
  }
  await env.DB.batch([
    ownerLog({
      objectType: 'report',
      objectId: String(id),
      facilityId: report.facility_id ?? undefined,
      // Not 'kept': an earlier report may have removed the item already.
      action: purged ? 'removed' : 'closed',
      reason: removeFor ?? undefined,
      details: { note },
    }),
    env.DB.prepare('UPDATE reports SET status = ?, resolution = ?, resolved_at = ? WHERE id = ?').bind(
      purged ? 'resolved' : 'dismissed',
      note,
      new Date().toISOString(),
      id,
    ),
  ]);
  return purged ?? 'closed';
}

// Correction requests -----------------------------------------------------------

export interface CorrectionRequest extends CorrectionRequestRow {
  name: string | null;
}

/** The oldest open requests, how many are open in all, every one at /corrections, and the last ones declined. */
export async function correctionQueue(): Promise<{ total: number; open: CorrectionRequest[]; closed: CorrectionRequest[] }> {
  const [open, closed] = await env.DB.batch<CorrectionRequestRow & { total: number }>([
    env.DB.prepare(
      "SELECT *, count(*) OVER () AS total FROM correction_requests WHERE status = 'open' ORDER BY created_at, id LIMIT ?",
    ).bind(PER_PAGE),
    env.DB.prepare(
      `SELECT * FROM (SELECT * FROM correction_requests WHERE status = 'corrected' ORDER BY resolved_at DESC, id DESC LIMIT ?)
       UNION ALL
       SELECT * FROM (SELECT * FROM correction_requests WHERE status = 'declined' ORDER BY resolved_at DESC, id DESC LIMIT ?)
       ORDER BY resolved_at DESC, id DESC`,
    ).bind(MAX_PUBLIC, PER_PAGE),
  ]);
  const places = await placesOf([...open!.results, ...closed!.results].map((r) => r.facility_slug));
  const named = (rows: CorrectionRequestRow[]) => rows.map((row) => ({ ...row, name: places.get(row.facility_slug)?.name ?? null }));
  return { total: open!.results[0]?.total ?? 0, open: named(open!.results), closed: named(closed!.results) };
}

export type CorrectionStatus = Exclude<CorrectionRequestRow['status'], 'open'>;

/** A closed request can be changed, to fix or take down its public note. Its date stays. */
export async function resolveCorrection(id: number, rawNote: unknown, status: CorrectionStatus): Promise<PurgeResult | 'no note' | 'gone'> {
  const request = await env.DB.prepare('SELECT facility_id FROM correction_requests WHERE id = ?').bind(id).first<{ facility_id: string }>();
  if (!request) return 'gone';
  const note = parseNote(rawNote);
  if (note === null) return 'no note';
  await env.DB.batch([
    ownerLog({ objectType: 'correction_request', objectId: String(id), facilityId: request.facility_id, action: status, details: { note } }),
    env.DB.prepare(
      'UPDATE correction_requests SET status = ?, public_note = ?, resolved_at = coalesce(resolved_at, ?) WHERE id = ?',
    ).bind(status, status === 'corrected' ? note : null, new Date().toISOString(), id),
  ]);
  return purgePages(['/corrections']);
}

/** Only what the public may see: never the claim, the link or who sent it. */
export interface PublicCorrection extends Pick<CorrectionRequestRow, 'id' | 'field' | 'facility_slug'> {
  note: string;
  resolved_at: string;
  name: string | null;
}

/** Newest first. Requests we declined aren't listed. */
export async function publicCorrections(): Promise<PublicCorrection[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, field, facility_slug, public_note AS note, resolved_at FROM correction_requests
     WHERE status = 'corrected' AND public_note IS NOT NULL ORDER BY resolved_at DESC, id DESC LIMIT ?`,
  )
    .bind(MAX_PUBLIC)
    .all<Omit<PublicCorrection, 'name'>>();
  const places = await placesOf(results.map((r) => r.facility_slug));
  return results.map((row) => ({ ...row, name: places.get(row.facility_slug)?.name ?? null }));
}
