// Finds the facilities a hospital's list means. Names come from a photo or from typing, so they can be
// misspelled, shortened, or have an address after them. Server only.
import { type NameMatch, normalizeText, resolvePlace, searchFacilityNames } from '../db/pages';
import { STATE_NAMES } from '../search/geo';

/** Per request. Each name can mean 9 queries and 240 comparisons, and the Free plan allows 50 queries and 10 ms of CPU. */
export const MAX_NAMES = 2;
const MAX_CHARS = 200;
const MAX_CANDIDATES = 3;
/** Places to compare per query. */
const POOL = 30;
const MIN_SCORE = 0.8;

export type Candidate = Pick<NameMatch, 'slug' | 'name' | 'city' | 'state'>;
export interface NameMatches {
  raw: string;
  /** The first candidate has this exact name, and no other place fits as well. The family still confirms it. */
  sure: boolean;
  candidates: Candidate[];
}

const words = (text: string) => new Set(text.split(' '));
const SHORT = new Map([
  ['asst', 'assisted'], ['cen', 'center'], ['centre', 'center'], ['cntr', 'center'], ['conv', 'convalescent'], ['ctr', 'center'],
  ['hlth', 'health'], ['hlthcare', 'healthcare'], ['hosp', 'hospital'], ['nrsg', 'nursing'], ['nsg', 'nursing'], ['rehab', 'rehabilitation'],
]);
/** Short forms in published names, most common first. */
const LONG = [['center', 'ctr'], ['convalescent', 'conv'], ['hospital', 'hosp'], ['nursing', 'nsg'], ['health', 'hlth']] as const;
const DROPPED = words('a and at inc llc of snf the');
/** Words that say what a place is, not which one it is. */
const GENERIC = words(
  'acute assisted care center convalescent facilities facility health healthcare home homes hospital list living nursing ' +
    'post rehabilitation residential senior skilled',
);
/** Too many places share these to search for one of them alone. */
const COMMON = words('city community creek garden gardens house los manor park san santa valley villa village vista west');

/** A photo's 'Sky1ine'. Plain numbers and '3rd' stay. */
const fixDigits = (word: string) =>
  /\p{L}{2}/u.test(word) && !/^\d+(st|nd|rd|th)$/.test(word)
    ? word.replaceAll('1', 'l').replaceAll('0', 'o').replaceAll('5', 's')
    : word;

const split = (name: string) => normalizeText(name).split(' ').map(fixDigits).filter((word) => !DROPPED.has(word));
const expand = (name: string) => name.split(' ').map((word) => SHORT.get(word) ?? word).join(' ');

/** The same name written different ways comes out the same. Only for comparing: the index has the published spelling. */
const canonical = (name: string) =>
  expand(split(name).join(' '))
    .replace(/\bhealth care\b/g, 'healthcare')
    .replace(/\bpostacute\b/g, 'post acute');

/** The ways a name may be published, to search for. */
function spellings(written: string): string[] {
  const full = expand(written);
  // Published names rarely shorten more than one word.
  const [long, short] = LONG.find(([word]) => full.split(' ').includes(word)) ?? ['', ''];
  const other = full.includes('health care') ? full.replace('health care', 'healthcare') : full.replace('healthcare', 'health care');
  // The last word also matches longer ones, so 'rehab' there finds 'rehabilitation' too.
  const rehabLast = (name: string) => (/\brehab/.test(name) ? `${name.replace(/\brehab(ilitation)?\b/g, ' ')} rehab` : name);
  return [...new Set([written, full, other, full.replace(long, short)].map(rehabLast))];
}

const distinctive = (name: string) => name.split(' ').filter((word) => word.length > 1 && !GENERIC.has(word));

interface Listing {
  name: string;
  /** The name as the list has it. */
  written: string;
  /** What follows the name: usually the address. */
  rest: string;
  /** The city, or the end of it, to search with. */
  city: string;
  zip: string | undefined;
  state: string | undefined;
}

const STATE_CODES = new Map(Object.entries(STATE_NAMES).map(([code, name]) => [name.toLowerCase(), code]));
const STATE_AT_END = new RegExp(`[\\s,]+(${[...STATE_CODES.keys()].join('|')})$`, 'i');
const tidyEnd = (text: string) => text.replace(/[\s,.;|-]+$/, '');
/** The name ends at a comma or a house number. */
const NAME_END = /(?!^)(?:,|\s\d{2,}\s)/;

/** Takes the state off the end: 'Modesto, CA', 'Modesto ca' or 'Modesto, California'. */
function takeState(text: string): [text: string, state: string | undefined] {
  const code = /(?:,\s*([a-z]{2})|\s(ca))$/i.exec(text) ?? /\s([A-Z]{2})$/.exec(text);
  const state = (code?.[1] ?? code?.[2])?.toLowerCase();
  if (code && state && Object.hasOwn(STATE_NAMES, state)) return [tidyEnd(text.slice(0, code.index)), state];
  // Only after an address or a comma: a place can be called 'Villa California'.
  const full = NAME_END.test(text) ? STATE_AT_END.exec(text) : null;
  return full ? [tidyEnd(text.slice(0, full.index)), STATE_CODES.get(full[1]!.toLowerCase())] : [text, undefined];
}

function cityWords(rest: string): string {
  const last = normalizeText(rest.slice(rest.lastIndexOf(',') + 1)).split(' ');
  if (last.length <= 3 && !/\d/.test(last.join(''))) return last.join(' ');
  // '12 Main St Modesto'. One word is enough to find San Mateo, but not Daly City.
  return last.slice(COMMON.has(last.at(-1)!) ? -2 : -1).join(' ');
}

function parse(raw: string): Listing {
  let text = tidyEnd(raw.slice(0, MAX_CHARS).replace(/(?:\+?1[ .-]?)?\(?\b\d{3}\)?[ .-]*\d{3}[ .-]\d{4}\b/g, ' ')).trim();
  const zip = /\b(\d{5})(?:-\d{4})?$/.exec(text);
  if (zip) text = tidyEnd(text.slice(0, zip.index));
  const [before, state] = takeState(text);
  text = before;
  const end = text.search(NAME_END);
  const cut = end === -1 ? text.length : end;
  return {
    name: canonical(text.slice(0, cut)),
    written: split(text.slice(0, cut)).join(' '),
    rest: normalizeText(text.slice(cut)),
    city: cityWords(text.slice(cut)),
    zip: zip?.[1],
    state,
  };
}

/** Jaro-Winkler: 1 is the same text, 0 is nothing alike. A shared start counts extra. */
function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const reach = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const used = new Uint8Array(b.length);
  const shared: string[] = [];
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - reach); j < Math.min(b.length, i + reach + 1); j++) {
      if (used[j] || a[i] !== b[j]) continue;
      used[j] = 1;
      shared.push(a[i]!);
      break;
    }
  }
  const m = shared.length;
  if (m === 0) return 0;
  let moved = 0;
  for (let j = 0, k = 0; j < b.length; j++) if (used[j] && b[j] !== shared[k++]) moved++;
  const jaro = (m / a.length + m / b.length + (m - moved / 2) / m) / 3;
  let start = 0;
  while (start < 4 && start < a.length && a[start] === b[start]) start++;
  return jaro + start * 0.1 * (1 - jaro);
}

/** Mostly the distinctive words: 'Vista Nursing Center' isn't 'Valley Nursing Center'. */
function alike(a: string, b: string): number {
  if (a === b) return 1;
  const telling = similarity(distinctive(a).join(' '), distinctive(b).join(' '));
  // Too far apart for the rest to matter.
  if (0.6 * telling + 0.4 < MIN_SCORE) return 0;
  return 0.6 * telling + 0.4 * similarity(a, b);
}

interface Rated {
  place: NameMatch;
  exact: boolean;
  /** 1: in the city the list gives. -1: in another state. 0: can't tell. */
  where: -1 | 0 | 1;
  /** The city comes from the address or ZIP code, not from the end of the name. */
  listed: boolean;
  score: number;
}

function rate(listing: Listing, zipCity: string | null, place: NameMatch): Rated {
  const city = normalizeText(place.city);
  const name = canonical(place.name);
  // 'Creekside San Jose': the city may follow the name with no comma. But 'Health Care of Reno' is a name.
  const cityAtEnd = listing.name.endsWith(` ${city}`);
  const likeness = Math.max(alike(listing.name, name), cityAtEnd ? alike(listing.name.slice(0, -city.length - 1), name) : 0);
  const inState = !listing.state || listing.state === place.state;
  const listed = inState && (zipCity === city || ` ${listing.rest}`.endsWith(` ${city}`));
  let where: Rated['where'] = 0;
  if (!inState) where = -1;
  else if (cityAtEnd || listed) where = 1;
  const bonus = where * 0.1 + (place.state === 'ca' ? 0.02 : 0);
  return { place, exact: likeness === 1, where, listed, score: likeness < MIN_SCORE ? 0 : likeness + bonus };
}

async function matchName(raw: string): Promise<NameMatches> {
  const listing = parse(raw);
  const telling = distinctive(listing.name).filter((word) => /\p{L}{3}/u.test(word));
  // A heading like 'Skilled Nursing Facilities' would match thousands.
  if (telling.length === 0) return { raw, sure: false, candidates: [] };

  const saysWhere = Boolean(listing.rest || listing.zip || listing.state);
  const zipPlace = listing.zip ? await resolvePlace(listing.zip) : null;
  const zipCity = zipPlace?.city ? normalizeText(zipPlace.city) : null;
  listing.state ??= zipPlace?.state;

  const seen = new Set<string>();
  const found: Rated[] = [];
  const search = async (q: string, match: 'all' | 'any') => {
    for (const place of await searchFacilityNames(q, { limit: POOL, match })) {
      // A hospital can't send anyone to a closed place.
      if (place.status === 'closed' || seen.has(place.slug)) continue;
      seen.add(place.slug);
      const rated = rate(listing, zipCity, place);
      if (rated.score > 0) found.push(rated);
    }
  };

  const rare = telling.filter((word) => !COMMON.has(word));
  const city = listing.city || zipCity;
  // Narrow searches first, because each returns only the first POOL places.
  const searches: [q: string, match: 'all' | 'any'][] = [
    [city ? `${telling.join(' ')} ${city}` : '', 'all'],
    ...spellings(listing.written).map((name): [string, 'all'] => [name, 'all']),
    [telling.join(' '), 'all'],
    [rare.join(' '), 'any'],
  ];
  for (const [q, match] of searches) {
    // An exact name in the address's city ends it. Elsewhere, 'any' can't add a better one, but the others
    // can find a second place with the same name spelled another way. A city guessed from the end of the
    // name isn't enough: 'Elm Hill Healthcare Center' can be Elm Hill Healthcare in Center, TX.
    if (found.some(({ exact, listed }) => exact && (listed || match === 'any'))) break;
    if (q) await search(q, match);
  }
  // Nothing: the longest word may be misspelled, so try its start.
  if (found.length === 0 && rare.length > 0) await search(rare.reduce((a, b) => (b.length > a.length ? b : a)).slice(0, 4), 'all');

  // Only places in the list's city, if there are any. A name can end in some other town's name: 'Center', MO.
  const local = found.filter(({ listed }) => listed);
  const isNamed = ({ exact, where }: Rated) => Number(exact && where !== -1);
  const ranked = (local.length > 0 ? local : found).sort((a, b) => isNamed(b) - isNamed(a) || b.score - a.score);
  const [first, ...others] = ranked;
  return {
    raw,
    sure: Boolean(first?.exact && (first.where === 1 || !saysWhere) && !others.some(isNamed)),
    candidates: ranked.slice(0, MAX_CANDIDATES).map(({ place: { slug, name, city, state } }) => ({ slug, name, city, state })),
  };
}

/** Up to 3 places for each name, best first: any California facility, or a nursing home in any state. */
export const matchNames = (names: string[]): Promise<NameMatches[]> => Promise.all(names.map(matchName));
