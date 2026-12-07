// Hides one AI summary or review from the site, for /admin/spot-check and /admin/reports.
import { getFacilityBySlug } from '../db/pages';
import { env } from '../env';
import { loadFacility } from '../facility/load';
import { citedFingerprint, citedSentences, citingItems, hiddenItems, hidesStateText, itemOfKey, sentencesKey, sentencesPrefix, STATE_TEXT_LIKE, stateTextKey } from '../facility/state-text';
import type { RemovalReason, ReviewRow, SuppressionRow } from '../models/app';
import type { FacilityKind, FacilityPage, SpotCheckItem } from '../models/pages';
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

const save = ({ type, facilityId, id }: Target, reason: string) =>
  env.DB.prepare(
    'INSERT INTO suppressions (facility_id, object_type, object_id, reason) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
  ).bind(facilityId, type, id, reason);

const hide = (target: Target, reason: string) => [
  ownerLog({ objectType: target.type, objectId: target.id, action: 'suppressed', facilityId: target.facilityId, reason }),
  save(target, reason),
];

/** Hides an AI item or its state text, also after its report is summarized again. */
async function hideCited(target: Target, sentences: string[], reason: string): Promise<void> {
  const statements = [
    ...((await isHidden(target)) ? [] : hide(target, reason)),
    ...(sentences.length > 0 ? [save({ ...target, id: sentencesKey(target.id, sentences) }, reason)] : []),
  ];
  if (statements.length > 0) await env.DB.batch(statements);
}

/** What a hidden AI item cited when it was hidden. Its page may no longer have the item. */
async function savedSentences({ type, facilityId, id }: Target): Promise<string[]> {
  const prefix = sentencesPrefix(id);
  const { results } = await env.DB.prepare(
    `SELECT object_id FROM suppressions
     WHERE facility_id = ?1 AND object_type = ?2 AND substr(object_id, 1, length(?3)) = ?3 AND lifted_at IS NULL`,
  )
    .bind(facilityId, type, prefix)
    .all<{ object_id: string }>();
  return results.flatMap((r) => r.object_id.slice(prefix.length).split(','));
}

/** Also finds a page by an old slug. */
export async function findPage(slug: string): Promise<FacilityPage | null> {
  let result = await getFacilityBySlug(slug);
  if (result?.found === 'alias') result = await getFacilityBySlug(result.slug);
  return result?.found === 'page' ? result.page : null;
}

/** What an item cited when it was picked for /admin/spot-check. */
async function sampledSentences(itemId: string, report: string | undefined): Promise<string[]> {
  const { results } = await env.PAGES.prepare(
    "SELECT json FROM spot_check_items WHERE json ->> 'kind' = 'summary' AND json ->> 'item_id' = ?",
  )
    .bind(itemId)
    .all<{ json: string }>();
  return results.flatMap(({ json }) => {
    const item = JSON.parse(json) as SpotCheckItem;
    return citedSentences(report ?? item.source_url ?? '', item);
  });
}

interface Found {
  target: Target;
  /** What the item cites. Empty if we only know its id. */
  sentences: string[];
  /** Without its sentences either, hiding it would hide nothing. */
  onPage: boolean;
  /** On the page with the state's own words only. */
  raw: boolean;
  slugs: string[];
}

/** Where an AI item's suppression is saved, the sentences it cites, and the slugs of the pages that show it. */
async function findItem(slug: string, itemId: string): Promise<Found | null> {
  const page = await findPage(slug);
  if (!page) return null;
  const change = page.owner_change;
  const linked = change && (await getFacilityBySlug(change.other_slug));
  const other = linked?.found === 'page' ? linked.page : null;

  // A new license's page also shows the old license's reports. Saved under the license the report
  // is about, the item is hidden on both, and on any other license that followed the same old one.
  // Found by the report's id, which starts the item's: the item itself may have a new id by now.
  const report = page.record.rcfe_reports.find(({ id }) => itemId.startsWith(`${id}-`));
  const { facility_id: facilityId } = other && report?.license === change?.other_license ? other : page;
  const target: Target = { type: 'ai_item', facilityId, id: itemId };
  const shown = citingItems(page.record).find(({ item }) => item.id === itemId);
  const cited = shown?.sentences ?? (await sampledSentences(itemId, report?.id));
  return {
    target,
    sentences: [...new Set([...cited, ...(await savedSentences(target))])],
    onPage: shown !== undefined,
    raw: shown !== undefined && shown.item.check !== 'passed',
    slugs: [page.slug, other?.slug, other?.owner_change?.other_slug].filter((slug) => slug !== undefined),
  };
}

/** Returns the slugs of the pages to purge, or null if there is nothing to hide. Check the reason first. */
export async function hideSummary(slug: string, itemId: string, reason: string): Promise<string[] | null> {
  const item = await findItem(slug, itemId);
  if (!item || (!item.onPage && item.sentences.length === 0)) return null;
  await hideCited(item.target, item.sentences, reason);
  return item.slugs;
}

export interface Live {
  /** AI items that show. hideSummary() with the old id hides them all. */
  summaries: { id: string; plain: string | null }[];
  /** Whether the state's own words show, with or without an AI summary. */
  stateText: boolean;
}

/**
 * What the page shows now from the sentences this item cited. Its report may have been summarized
 * again, which gives its items new ids. null: we don't know what it cited.
 */
export async function liveItems(slug: string, itemId: string): Promise<Live | null> {
  const item = await findItem(slug, itemId);
  if (!item || item.sentences.length === 0) return null;
  const loaded = await loadFacility(item.slugs[0]!);
  if (loaded?.found !== 'page') return null;
  const citing = citingItems(loaded.page.record).filter(({ sentences }) => sentences.some((hash) => item.sentences.includes(hash)));
  return {
    summaries: citing.flatMap(({ item: { id, check, plain } }) => (check === 'passed' && !loaded.suppressed.includes(id) ? [{ id, plain }] : [])),
    stateText: citing.some((c) => !hidesStateText(loaded.suppressed, c.item.id)),
  };
}

/** Also hides the state's own sentences for an item whose AI summary is already hidden, or that has none. Returns the slugs to purge. */
export async function hideStateText(slug: string, itemId: string): Promise<string[] | 'gone' | 'not unpublished'> {
  const item = await findItem(slug, itemId);
  if (!item || (!item.onPage && item.sentences.length === 0)) return 'gone';
  if (!(await isHidden(item.target))) {
    const live = await liveItems(slug, itemId);
    // Anyone can report an item under the wrong home. That home shows none of its text.
    if (live ? live.summaries.length > 0 || !live.stateText : !item.raw) return 'not unpublished';
  }
  const target = { ...item.target, id: stateTextKey(itemId) };
  // The line shown in its place says it had personal details, so that is the only reason.
  await hideCited(target, item.sentences, 'personal_info');
  // The summary may have been hidden by its id only. It must stay off after showStateText().
  await hideCited(item.target, item.sentences, 'personal_info');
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
      env.DB.prepare(
        `UPDATE suppressions SET lifted_at = ?1 WHERE lifted_at IS NULL AND (id = ?2
           OR (facility_id = ?3 AND object_type = 'ai_item' AND substr(object_id, 1, length(?4)) = ?4))`,
      ).bind(new Date().toISOString(), id, facilityId, sentencesPrefix(objectId)),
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
  /**
   * Set when the page no longer has every sentence that was hidden. If the state reworded one, the new
   * words may be showing. The value is for recheckedStateText, once the owner has looked.
   */
  recheck: string | null;
  /** With `recheck`: the report's items that show the state's own words and have no AI summary. */
  raw: { id: string; text: string }[];
  /** False: not looked at today, because there are more than MAX_CHECKED homes. */
  checked: boolean;
}

/** Homes whose pages are read per request. The Free plan allows 50 queries and 10 ms of CPU. */
export const MAX_CHECKED = 8;

/** Each hide's citedFingerprint() when the owner last looked, by facility and key. */
async function lastRechecks(keys: string[]): Promise<Map<string, string>> {
  const { results } = await env.DB.prepare(
    `SELECT facility_id, object_id, details_json ->> 'seen' AS seen FROM moderation_log
     WHERE object_type = 'ai_item' AND action = 'rechecked' AND object_id IN (SELECT value FROM json_each(?)) ORDER BY id`,
  )
    .bind(JSON.stringify(keys))
    .all<{ facility_id: string; object_id: string; seen: string }>();
  return new Map(results.map((r) => [`${r.facility_id} ${r.object_id}`, r.seen]));
}

/** Every item whose state text is hidden now, newest first. */
export async function hiddenStateText(now = Date.now()): Promise<HiddenStateText[]> {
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
  const { results: saved } = await env.DB.prepare(
    `SELECT facility_id, object_id FROM suppressions
     WHERE object_type = 'ai_item' AND lifted_at IS NULL AND facility_id IN (SELECT value FROM json_each(?))`,
  )
    .bind(JSON.stringify(results.map((r) => r.facility_id)))
    .all<Pick<SuppressionRow, 'facility_id' | 'object_id'>>();
  const rechecks = await lastRechecks(results.map((r) => r.object_id));
  // With too many homes for one request, each day looks at the next ones.
  const homes = pages.toSorted((a, b) => (a.facility_id < b.facility_id ? -1 : 1));
  const start = homes.length > MAX_CHECKED ? (Math.floor(now / 86_400_000) * MAX_CHECKED) % homes.length : 0;
  const today = [...homes.slice(start), ...homes.slice(0, start)].slice(0, MAX_CHECKED);
  const shown = new Map(
    await Promise.all(
      today.map(async ({ facility_id, slug }) => {
        const record = (await findPage(slug))?.record;
        const ids = saved.filter((s) => s.facility_id === facility_id).map((s) => s.object_id);
        return [facility_id, record && { ids, cited: citingItems(record), suppressed: hiddenItems(ids, record) }] as const;
      }),
    ),
  );
  return results.map(({ object_id, ...row }) => {
    const page = pages.find((p) => p.facility_id === row.facility_id);
    const item = itemOfKey(object_id);
    const home = shown.get(row.facility_id);
    const hidden: HiddenStateText = {
      ...row, item, slug: page?.slug ?? null, name: page?.name ?? null, kind: page?.kind ?? null,
      recheck: null, raw: [], checked: !page || home !== undefined,
    };
    if (!home) return hidden;
    const prefix = sentencesPrefix(object_id);
    const hashes = home.ids.flatMap((id) => (id.startsWith(prefix) ? id.slice(prefix.length).split(',') : []));
    const onPage = new Set(home.cited.flatMap((c) => c.sentences));
    // Without sentences it was hidden by its id only.
    if (hashes.length > 0 ? hashes.every((hash) => onPage.has(hash)) : home.cited.some((c) => c.item.id === item)) return hidden;

    let report = home.cited.filter((c) => item.startsWith(`${c.report}-`));
    // A nursing home inspection's id can change, so then it could be any of them.
    if (report.length === 0 && page?.kind === 'snf') report = home.cited;
    const fingerprint = citedFingerprint(report);
    if (rechecks.get(`${row.facility_id} ${object_id}`) === fingerprint) return hidden;
    const raw = report
      .filter((c) => c.item.check !== 'passed' && c.sentences.length > 0 && !hidesStateText(home.suppressed, c.item.id))
      .map((c) => ({ id: c.item.id, text: c.item.source_sentences.map((s) => s.text).join(' ') }));
    return { ...hidden, recheck: fingerprint, raw };
  });
}

/** Hides the state's words for a `raw` item of a hide that needs a recheck. `id` is that hide's. Returns the slugs to purge. */
export async function hideRawText(id: number, itemId: string): Promise<string[] | 'gone' | 'not unpublished'> {
  const facilityId = await env.DB.prepare("SELECT facility_id FROM suppressions WHERE id = ? AND object_type = 'ai_item' AND object_id LIKE ?")
    .bind(id, STATE_TEXT_LIKE)
    .first<string>('facility_id');
  const slug = facilityId && (await env.PAGES.prepare('SELECT slug FROM facility_pages WHERE facility_id = ?').bind(facilityId).first<string>('slug'));
  return slug ? hideStateText(slug, itemId) : 'gone';
}

/** The owner looked at a changed report. `seen` is the `recheck` they were shown, so a later change asks again. */
export async function recheckedStateText(id: number, seen: string): Promise<'rechecked' | 'gone'> {
  const row = await env.DB.prepare(
    "SELECT facility_id, object_id FROM suppressions WHERE id = ? AND object_type = 'ai_item' AND object_id LIKE ? AND lifted_at IS NULL",
  )
    .bind(id, STATE_TEXT_LIKE)
    .first<Pick<SuppressionRow, 'facility_id' | 'object_id'>>();
  // Log rows can't be erased, so nothing but a fingerprint gets in.
  if (!row || !/^[0-9a-f]{16}$/.test(seen)) return 'gone';
  await ownerLog({ objectType: 'ai_item', objectId: row.object_id, action: 'rechecked', facilityId: row.facility_id, details: { seen } }).run();
  return 'rechecked';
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
