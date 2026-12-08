// Reads from PAGES, the published data. One D1 query per call. Nothing here writes.
import { env } from '../env';
import type {
  CityPage,
  FacilityKind,
  FacilityPage,
  PlaceLookup,
  SearchChunk,
  SearchIndexEntry,
  SourceFreshness,
} from '../models/pages';

/** D1 returns a BLOB as an array of bytes. */
type Blob = ArrayBuffer | number[];

async function gunzip<T>(blob: Blob): Promise<T> {
  const body = new Response(new Uint8Array(blob)).body!;
  return new Response(body.pipeThrough(new DecompressionStream('gzip'))).json() as Promise<T>;
}

export type FacilityResult =
  | { found: 'page'; page: FacilityPage }
  /** An old slug: redirect to /facility/{slug}. */
  | { found: 'alias'; slug: string };

export async function getFacilityBySlug(slug: string): Promise<FacilityResult | null> {
  const row = await env.PAGES.prepare(
    `SELECT slug, CASE WHEN slug = ?1 THEN model END AS model FROM facility_pages
     WHERE slug = coalesce(
       (SELECT slug FROM facility_pages WHERE slug = ?1),
       (SELECT slug FROM facility_aliases WHERE alias = ?1))`,
  )
    .bind(slug)
    .first<{ slug: string; model: Blob | null }>();
  if (!row) return null;
  return row.model ? { found: 'page', page: await gunzip<FacilityPage>(row.model) } : { found: 'alias', slug: row.slug };
}

export const MAX_FACILITIES = 20;

/** Result cards, in the order asked for. Unknown slugs are left out, and anything past the first 20. */
export async function getFacilitiesBySlugs(slugs: string[]): Promise<SearchIndexEntry[]> {
  const wanted = [...new Set(slugs)].slice(0, MAX_FACILITIES);
  if (wanted.length === 0) return [];
  const { results } = await env.PAGES.prepare(
    `SELECT slug, card FROM facility_pages WHERE slug IN (${wanted.map(() => '?').join(', ')})`,
  )
    .bind(...wanted)
    .all<{ slug: string; card: string }>();
  const cards = new Map(results.map((r) => [r.slug, r.card]));
  return wanted.flatMap((slug) => {
    const card = cards.get(slug);
    return card ? [JSON.parse(card) as SearchIndexEntry] : [];
  });
}

export async function getCityPage(state: string, slug: string): Promise<CityPage | null> {
  const model = await env.PAGES.prepare('SELECT model FROM city_pages WHERE key = ?')
    .bind(`${state}/${slug}`)
    .first<Blob>('model');
  return model && gunzip<CityPage>(model);
}

export type CitySummary = Pick<CityPage, 'slug' | 'name' | 'county' | 'facility_count'>;

export async function listCities(state: string): Promise<CitySummary[]> {
  const { results } = await env.PAGES.prepare(
    'SELECT slug, name, county, facility_count FROM city_pages WHERE state = ? ORDER BY county, name',
  )
    .bind(state)
    .all<CitySummary>();
  return results;
}

/** The stored gzip bytes, to send with Content-Encoding: gzip and encodeBody: 'manual'. Saves the CPU of decoding. */
export async function getSearchChunkGzip(key: string): Promise<Uint8Array<ArrayBuffer> | null> {
  const json = await env.PAGES.prepare('SELECT json FROM search_chunks WHERE key = ?').bind(key).first<Blob>('json');
  return json && new Uint8Array(json);
}

export async function getSearchChunk(key: string): Promise<SearchChunk | null> {
  const bytes = await getSearchChunkGzip(key);
  return bytes && gunzip<SearchChunk>(bytes.buffer);
}

/** Same rule as PlaceLookup.norm: lower case, no accents or apostrophes, other punctuation as single spaces. */
export function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\p{M}'’‘`]/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const PLACE_COLUMNS =
  'key, kind, norm, label, city, city_slug, state, county, lat, lng, chunk_key, facility_count';
const PLACE_ORDER = "state = 'ca' DESC, facility_count DESC, label";

/** Cities and ZIP codes that start with q. Needs 2 characters. */
export async function suggestPlaces(q: string, limit = 8): Promise<PlaceLookup[]> {
  const start = normalizeText(q);
  if (start.length < 2) return [];
  const { results } = await env.PAGES.prepare(
    `SELECT ${PLACE_COLUMNS} FROM places_lookup WHERE norm >= ?1 AND norm < ?1 || '~' ORDER BY ${PLACE_ORDER} LIMIT ?2`,
  )
    .bind(start, limit)
    .all<PlaceLookup>();
  return results;
}

const STATES = new Set(
  'al ak az ar ca co ct de dc fl ga gu hi id il in ia ks ky la me md ma mi mn ms mo mt ne nv nh nj nm ny nc nd oh ok or pa pr ri sc sd tn tx ut vt va vi wa wv wi wy'.split(' '),
);

/**
 * One place for what someone typed: '94404', 'Foster City', 'Reno, NV' or 'Foster City, California 94404'.
 * A ZIP code wins. A city name in several states means the California one, then the one with most facilities.
 * But a place with none comes last: 'Durham' is in North Carolina, not the small town in California.
 */
export async function resolvePlace(q: string): Promise<PlaceLookup | null> {
  const text = normalizeText(q).replace(/ california\b/, ' ca');
  const zip = /(?:^| )(\d{5})(?: \d{4})?$/.exec(text)?.[1];
  let name = text;
  let state: string | null = null;
  const tail = / ([a-z]{2})$/.exec(text)?.[1];
  if (tail && STATES.has(tail)) {
    state = tail;
    name = text.slice(0, -3);
  }
  return env.PAGES.prepare(
    `SELECT ${PLACE_COLUMNS} FROM places_lookup WHERE norm = ?1 AND (?2 IS NULL OR state = ?2) ORDER BY facility_count > 0 DESC, ${PLACE_ORDER} LIMIT 1`,
  )
    .bind(zip ?? name, state)
    .first<PlaceLookup>();
}

export interface NameMatch {
  slug: string;
  name: string;
  city: string;
  state: string;
  kind: FacilityKind;
  status: FacilityPage['status'];
}

/**
 * Facilities by name and city, best match first. The last word may be unfinished.
 * match 'any' needs only one of the words, for names copied from a list. Take out common
 * words first ('nursing', 'care', 'center'), or thousands of facilities match and get ranked.
 */
export async function searchFacilityNames(
  q: string,
  { limit = 8, match = 'all' }: { limit?: number; match?: 'all' | 'any' } = {},
): Promise<NameMatch[]> {
  const text = normalizeText(q);
  if (text.length < 2) return [];
  // Quoted, so typed words are never read as FTS5 operators.
  const words = text.split(' ').slice(0, 12).map((word) => `"${word}"`);
  const { results } = await env.PAGES.prepare(
    `SELECT p.slug, p.name, p.city, p.state, p.kind, p.status
     FROM facility_names_fts f JOIN facility_pages p ON p.id = f.rowid
     WHERE facility_names_fts MATCH ?1 ORDER BY f.rank LIMIT ?2`,
  )
    .bind(`${words.join(match === 'all' ? ' AND ' : ' OR ')}*`, limit)
    .all<NameMatch>();
  return results;
}

export async function getFreshness(): Promise<SourceFreshness[]> {
  const { results } = await env.PAGES.prepare(
    `SELECT source, name, url, expected_days, as_of, last_success_at, last_checked_at, status, note
     FROM source_freshness ORDER BY source`,
  ).all<SourceFreshness>();
  return results;
}

/** generated_at, data_version. */
export async function getMeta(): Promise<Record<string, string>> {
  const { results } = await env.PAGES.prepare('SELECT key, value FROM meta').all<{ key: string; value: string }>();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}

export type SitemapKind = 'rcfe' | 'snf-ca' | 'snf-us' | 'places';
/** URLs per sitemap file. Far below the 50,000 limit, to stay inside 10 ms of CPU. */
export const SITEMAP_SIZE = 1000;

const SITEMAP_FROM: Record<SitemapKind, string> = {
  rcfe: "facility_pages WHERE robots = 'index' AND kind = 'rcfe'",
  'snf-ca': "facility_pages WHERE robots = 'index' AND kind = 'snf' AND scope = 'ca_full'",
  'snf-us': "facility_pages WHERE robots = 'index' AND kind = 'snf' AND scope = 'us_cms'",
  places: "city_pages WHERE robots = 'index'",
};

/** Indexable pages, SITEMAP_SIZE at a time. */
export async function listSitemap(kind: SitemapKind, offset = 0): Promise<{ path: string; data_changed_at: string }[]> {
  const [path, order] = kind === 'places' ? ["'/places/' || key", 'key'] : ["'/facility/' || slug", 'slug'];
  const { results } = await env.PAGES.prepare(
    `SELECT ${path} AS path, data_changed_at FROM ${SITEMAP_FROM[kind]} ORDER BY ${order} LIMIT ${SITEMAP_SIZE} OFFSET ?`,
  )
    .bind(offset)
    .all<{ path: string; data_changed_at: string }>();
  return results;
}

/** How many URLs each kind has, for the sitemap index. */
export async function countSitemap(): Promise<Record<SitemapKind, number>> {
  const counts = Object.entries(SITEMAP_FROM).map(([kind, from]) => `(SELECT count(*) FROM ${from}) AS "${kind}"`);
  return (await env.PAGES.prepare(`SELECT ${counts.join(', ')}`).first<Record<SitemapKind, number>>())!;
}
