import type { SourceFreshness } from '../models/pages';

const DAY_MS = 86_400_000;

const daysSince = (time: string, now: number) => Math.max(0, Math.floor((now - Date.parse(time)) / DAY_MS));

export const days = (count: number) => `${count} ${count === 1 ? 'day' : 'days'}`;

export function ago(time: string, now = Date.now()): string {
  const age = daysSince(time, now);
  return age === 0 ? 'less than a day ago' : `${days(age)} ago`;
}

/**
 * How a source is doing, in words. It also uses the clock, so a source still turns
 * late when the Mac's jobs, which write `status`, have stopped.
 */
export function staleness(source: SourceFreshness, now = Date.now()): { ok: boolean; text: string } {
  const { status, note, last_success_at, expected_days } = source;
  if (!last_success_at) return { ok: false, text: 'Late. No data yet.' };
  const age = daysSince(last_success_at, now);
  if (age > expected_days) return { ok: false, text: `Late by ${days(age - expected_days)}.` };
  // Late although we fetched it recently: the source itself has stopped changing.
  if (status === 'late') return { ok: false, text: `Late. ${note ?? 'No new data.'}` };
  if (status === 'failed') return { ok: false, text: `Not late yet. ${note ?? 'The last update had a problem.'}` };
  return { ok: true, text: 'On time.' };
}

/** Days since the daily freshness check last ran, or null if it is up to date. */
export function missedChecks(sources: SourceFreshness[], now = Date.now()): number | null {
  const last = sources.map((s) => s.last_checked_at).sort().at(-1);
  const age = last ? daysSince(last, now) : 0;
  return age >= 2 ? age : null;
}
