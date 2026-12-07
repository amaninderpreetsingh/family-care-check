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
 *
 * A late source's note has the day its content last changed. `last_success_at` can be newer:
 * fetching the same file again moves it.
 */
export function staleness(source: SourceFreshness, now = Date.now()): { ok: boolean; text: string } {
  const { status, note, last_success_at, expected_days } = source;
  if (!last_success_at) return { ok: false, text: 'Late. No data yet.' };
  const changed = status === 'late' ? /\bsince (\d{4}-\d{2}-\d{2})\b/.exec(note ?? '')?.[1] : undefined;
  if (changed) return { ok: false, text: `Late by ${days(Math.max(1, daysSince(changed, now) - expected_days))}. ${note}` };
  const age = daysSince(last_success_at, now);
  if (age > expected_days) return { ok: false, text: `Late by ${days(age - expected_days)}.` };
  if (status === 'late') return { ok: false, text: `Late. ${note ?? 'No new data.'}` };
  if (status === 'failed') return { ok: false, text: `Not late yet. ${note ?? 'The last update had a problem.'}` };
  return { ok: true, text: 'On time.' };
}

/**
 * Sources the daily freshness check hasn't looked at for 2 days or more, or null if there are none.
 * `days` is for the one it looked at last. `names` is empty when it missed them all: it has stopped.
 */
export function missedChecks(sources: SourceFreshness[], now = Date.now()): { days: number; names: string[] } | null {
  const missed = sources.filter((s) => daysSince(s.last_checked_at, now) >= 2);
  if (missed.length === 0) return null;
  return {
    days: Math.min(...missed.map((s) => daysSince(s.last_checked_at, now))),
    names: missed.length === sources.length ? [] : missed.map((s) => s.name),
  };
}
