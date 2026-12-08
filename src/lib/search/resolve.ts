// Turns what someone typed into a place or a list of facilities. Server only.
import { normalizeText, resolvePlace, searchFacilityNames, suggestPlaces } from '../db/pages';
import type { PlaceLookup } from '../models/pages';
import { STATE_NAMES, zipState } from './geo';

const MAX_CHARS = 100;
const MAX_ITEMS = 8;

export interface Suggestion {
  kind: 'city' | 'zip' | 'facility';
  label: string;
  /** A path on this site. */
  href: string;
}

/** Outside California we have nursing homes only. */
const OUTSIDE_CA = {
  outside_ca: true,
  facility_kinds: ['snf'],
  // As PhoneLink takes them.
  help_line: { name: 'Eldercare Locator', number: '18006771116', label: '1-800-677-1116' },
} as const;

type InState = { state: string; state_name: string } & (typeof OUTSIDE_CA | { outside_ca?: undefined });
function inState(state: string): InState {
  const names = { state, state_name: STATE_NAMES[state] ?? state.toUpperCase() };
  return state === 'ca' ? names : { ...names, ...OUTSIDE_CA };
}

const NOWHERE = { lat: null, lng: null, county: null } as const;

export type Resolved =
  | (Pick<PlaceLookup, 'kind' | 'label' | 'lat' | 'lng' | 'county' | 'city' | 'city_slug' | 'chunk_key' | 'facility_count'> & InState)
  /** Only the state is known: 'Nevada', or a city or ZIP code there that we don't have. */
  | (typeof NOWHERE & { kind: 'state'; label: string } & InState)
  | (typeof NOWHERE & { kind: 'facility'; label: string; state: null; items: Suggestion[] })
  | (typeof NOWHERE & { kind: 'none'; label: string; state: null });

const STATE_WORDS: [word: string, state: string][] = [
  ...Object.entries(STATE_NAMES).flatMap(([state, name]): [string, string][] => [[normalizeText(name), state], [state, state]]),
  ['d c', 'dc'],
];
/** State codes that are also everyday words: 'help me' isn't about Maine. */
const ALSO_WORDS = new Set(['hi', 'id', 'in', 'la', 'ma', 'me', 'ok', 'or', 'pa']);

/** One way to read the text. states null: any state. */
interface Reading {
  name: string;
  states: string[] | null;
  /** The text clearly names a state. */
  sure: boolean;
}

/**
 * 'Reno, Nevada' is Reno in Nevada. Without the comma, try the whole text first: 'Port Washington' is a city.
 * unfinished: the state after a comma may be cut short.
 */
function readings(q: string, unfinished = false): Reading[] {
  const comma = q.lastIndexOf(',');
  const name = normalizeText(q.slice(0, Math.max(comma, 0)));
  if (name) {
    const end = normalizeText(q.slice(comma + 1));
    const states = STATE_WORDS.filter(([word]) => (unfinished ? word.startsWith(end) : word === end)).map(([, state]) => state);
    if (states.length > 0) return [{ name, states, sure: true }];
  }
  const text = normalizeText(q);
  const whole: Reading = { name: text, states: null, sure: false };
  // The longest match: West Virginia, not Virginia.
  const [last] = STATE_WORDS.filter(([word]) => text.endsWith(` ${word}`)).sort(([a], [b]) => b.length - a.length);
  if (!last) return [whole];
  const [word, state] = last;
  return [whole, { name: text.slice(0, -word.length - 1), states: [state], sure: !ALSO_WORDS.has(word) }];
}

/** The first answer that isn't empty. */
async function firstFound<T>(tries: Reading[], find: (reading: Reading) => Promise<T[]>): Promise<T[]> {
  for (const reading of tries) {
    const found = await find(reading);
    if (found.length > 0) return found;
  }
  return [];
}

// Words that thousands of facilities share. Ranking that many on every keystroke would use up
// D1's free daily reads, so a name search needs a word that isn't one of these or the start of one.
const COMMON = (
  'and assisted board care center convalescent elderly facility healthcare homes hospital house living los manor nursing ' +
  'post acute rehabilitation residence residential san santa senior seniors skilled the villa'
).split(' ');

async function findFacilities({ name, states }: Reading): Promise<Suggestion[]> {
  if (!name.split(' ').some((word) => word.length > 2 && !COMMON.some((common) => common.startsWith(word)))) return [];
  const matches = await searchFacilityNames(name, { limit: states ? 50 : MAX_ITEMS });
  return matches
    .filter((match) => !states || states.includes(match.state))
    .slice(0, MAX_ITEMS)
    .map(({ slug, name, city, state, status }) => ({
      kind: 'facility',
      label: `${name}, ${city}, ${state.toUpperCase()}${status === 'closed' ? ' (closed)' : ''}`,
      href: `/facility/${slug}`,
    }));
}

async function findPlaces({ name, states }: Reading): Promise<PlaceLookup[]> {
  const places = await suggestPlaces(name, states ? 50 : MAX_ITEMS);
  return places.filter((place) => !states || states.includes(place.state));
}

function placeSuggestion({ kind, norm, label, state, city_slug }: PlaceLookup): Suggestion {
  if (kind === 'city' && city_slug) return { kind, label, href: `/places/${state}/${city_slug}` };
  return { kind, label, href: `/search?q=${encodeURIComponent(kind === 'zip' ? norm : label)}` };
}

/** Places, then facilities. The text may be unfinished: 'fost', 'Foster City, C' or 'devonsh'. */
export async function suggest(q: string): Promise<Suggestion[]> {
  const tries = readings(q.slice(0, MAX_CHARS), true);
  const [places, facilities] = await Promise.all([firstFound(tries, findPlaces), firstFound(tries, findFacilities)]);
  // Keep room for facilities: a town and a nursing home often share a name.
  return [...places.slice(0, Math.max(5, MAX_ITEMS - facilities.length)).map(placeSuggestion), ...facilities].slice(0, MAX_ITEMS);
}

const foundPlace = ({ kind, label, lat, lng, county, state, city, city_slug, chunk_key, facility_count }: PlaceLookup): Resolved => ({
  kind, label, lat, lng, county, city, city_slug, chunk_key, facility_count, ...inState(state),
});
const foundState = (state: string): Resolved => ({ ...NOWHERE, kind: 'state', label: STATE_NAMES[state]!, ...inState(state) });

/** One answer for a finished search: a place, else facilities with that name, else just the state. */
export async function resolveSearch(q: string): Promise<Resolved> {
  const label = q.trim().slice(0, MAX_CHARS);
  const none: Resolved = { ...NOWHERE, kind: 'none', label, state: null };
  const text = normalizeText(label);
  if (text.length < 2) return none;

  const zip = /^(.*?) ?\b(\d{5})(?: \d{4})?$/.exec(text);
  if (zip) {
    const [, before, code] = zip as unknown as [string, string, string];
    const place = await resolvePlace(code);
    if (place) return foundPlace(place);
    // Not a ZIP code we have. Use the city before it, but only in the ZIP code's own state:
    // 'Pasadena 77501' is in Texas.
    const state = zipState(code);
    if (state && before) {
      for (const { name } of readings(before)) {
        const city = await resolvePlace(`${name} ${state}`);
        if (city) return foundPlace(city);
      }
    }
    return state && state !== 'ca' ? foundState(state) : none;
  }

  // 'Nevada' is the state, not Nevada, Missouri. But 'New York' is also a city in New York.
  const state = text.length > 2 && STATE_WORDS.find(([word]) => word === text)?.[1];
  if (state) {
    const place = await resolvePlace(state === 'dc' ? 'washington dc' : `${text} ${state}`);
    return place ? foundPlace(place) : foundState(state);
  }

  const tries = readings(label);
  const [place] = await firstFound(tries, async ({ name, states }) => {
    const found = await resolvePlace(states ? `${name} ${states[0]}` : name);
    return found ? [found] : [];
  });
  if (place) return foundPlace(place);

  const items = await firstFound(tries, findFacilities);
  if (items.length > 0) return { ...NOWHERE, kind: 'facility', label, state: null, items };

  const last = tries.at(-1)!;
  return last.sure && last.states![0] !== 'ca' ? foundState(last.states![0]!) : none;
}
