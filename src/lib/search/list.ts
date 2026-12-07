// What the results list shows: distance, filters and order. Runs on the server for the
// first cards, and in the browser for every change after that.
import type { SearchIndexEntry } from '../models/pages';
import type { PlanAnswers } from '../plan/types';
import { milesBetween, scoreFit } from '../score/fit';

export const MILES = [5, 15, 30] as const;
export type Sort = 'match' | 'fit' | 'quality';
export type Need = 'memory' | 'hospice' | 'medi_cal' | 'medicare' | 'small';

export interface Place {
  /** As in "Care near Foster City": a city or a ZIP code. */
  name: string;
  lat: number;
  lng: number;
}

export interface Filters {
  type: 'all' | SearchIndexEntry['kind'];
  needs: Need[];
  miles: (typeof MILES)[number];
}

export const START: Filters = { type: 'all', needs: [], miles: 5 };
/** Cards shown at first, and added by each "Show more". */
export const PAGE_SIZE = 30;

// Only a yes in the records counts. The filter form says that unknowns are left out.
const MEETS: Record<Need, (e: SearchIndexEntry) => boolean> = {
  memory: (e) => e.flags.memory === true,
  hospice: (e) => e.flags.hospice === true,
  medi_cal: (e) => (e.kind === 'snf' ? e.flags.medicaid : e.flags.alw) === true,
  medicare: (e) => e.flags.medicare === true,
  small: (e) => e.capacity !== null && e.capacity <= 6,
};

/** null: we don't know where it is. */
function milesFrom(place: Place, { lat, lng }: SearchIndexEntry): number | null {
  return lat === null || lng === null ? null : milesBetween(place.lat, place.lng, lat, lng);
}

export function typeLine(place: Place, entry: SearchIndexEntry): string {
  const miles = milesFrom(place, entry);
  if (miles === null) return entry.type_line;
  const shown = Math.round(miles);
  return `${entry.type_line} · ${shown < 1 ? 'less than 1 mile' : `about ${shown} ${shown === 1 ? 'mile' : 'miles'}`}`;
}

export function filterEntries(entries: SearchIndexEntry[], place: Place, { type, needs, miles }: Filters): SearchIndexEntry[] {
  return entries.filter((e) => {
    const away = milesFrom(place, e);
    // Without coordinates, the same city or ZIP code is near enough.
    const near = away === null ? e.city === place.name || e.zip === place.name : away <= miles;
    return near && (type === 'all' || e.kind === type) && needs.every((need) => MEETS[need](e));
  });
}

/** Best first. Quality puts places without our score last, by Medicare stars. */
export function sortEntries(entries: SearchIndexEntry[], sort: Sort, answers: Partial<PlanAnswers>): SearchIndexEntry[] {
  const keysOf = (e: SearchIndexEntry): number[] => {
    const record = [e.quality ?? -1, e.stars ?? -1];
    return sort === 'quality' ? record : [scoreFit(answers, e)[sort], ...record];
  };
  return entries
    .map((entry) => ({ entry, keys: keysOf(entry) }))
    .sort((a, b) => {
      const i = a.keys.findIndex((key, n) => key !== b.keys[n]);
      return i < 0 ? a.entry.name.localeCompare(b.entry.name) : b.keys[i]! - a.keys[i]!;
    })
    .map(({ entry }) => entry);
}
