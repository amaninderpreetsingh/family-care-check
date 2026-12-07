import type { Source } from '../models/pages';

const DAY_MS = 86_400_000;
const GRACE_DAYS = 90;

/** Sources more than 90 days past their expected refresh. Uses the clock, so it works even if the ETL has stopped. */
export function lateSources(sources: Source[], now = Date.now()): Source[] {
  return sources.filter(
    (s) => s.expected_days !== null && now - Date.parse(s.as_of) > (s.expected_days + GRACE_DAYS) * DAY_MS,
  );
}

const longDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** "2026-07-24" becomes "24 July 2026". */
export const formatDate = (date: string) => longDate.format(Date.parse(date));
