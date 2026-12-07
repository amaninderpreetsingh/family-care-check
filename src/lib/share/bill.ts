// Finds the rate and the date in the text of a bill. A wrong price is worse than none,
// so anything unclear is left for the family to type.
import type { TextLine } from '../discharge/vision';
import type { ShareDraft } from '../store/session';

type Price = NonNullable<ShareDraft['price']>;
export type BillFields = Pick<Price, 'rate' | 'bill_month'>;

/** How sure Tesseract must be of every word in a line, out of 100. */
const MIN_WORD = 80;

/** A higher "daily" rate, in cents, is probably for a month. */
const MAX_DAILY = 200_000;

const MONEY = /^\$?(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})$/;
const RATE = /\b(room (and|&) board|rate|rent)\b/i;
/** The only words a rate line may have. Any other word, like "wheelchair" or "prorated", can make it a different price. */
const RATE_WORD = /^(room|and|&|board|base|daily|monthly|rate|rent|per|a|\/|\/?days?|\/?month|\/mo|@|at|x|=)[:.]?$/i;
const BILL_DATE = /\b(statement|invoice|bill|billing) date\b/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function cents(word: string): number[] {
  const match = MONEY.exec(word);
  return match ? [Number(match[1]!.replaceAll(',', '')) * 100 + Number(match[2])] : [];
}

function rateIn(text: string): Price['rate'] {
  const words = text.split(/\s+/);
  const amounts = words.flatMap(cents);
  const others = words.filter((word) => !MONEY.test(word) && !RATE_WORD.test(word));
  const [each, sum] = amounts;
  if (!RATE.test(text) || !each) return undefined;
  // "31 days @ 410.00 12,710.00": the sum proves the daily rate.
  if (amounts.length === 2 && others.length === 1 && /\bdays?\b/i.test(text)) {
    const days = /^\d{1,2}$/.test(others[0]!) ? Number(others[0]) : 0;
    return days > 1 && days * each === sum ? { amount: each / 100, per: 'day' } : undefined;
  }
  if (amounts.length > 1 || others.length > 0) return undefined;
  // Without "daily" or "monthly", the amount could be for part of a month.
  const day = /\b(daily|(per|a) day)\b|\/ ?day\b/i.test(text);
  const month = /\b(monthly|(per|a) month)\b|\/ ?mo(nth)?\b/i.test(text);
  if (day && each > MAX_DAILY) return undefined;
  return day === month ? undefined : { amount: each / 100, per: day ? 'day' : 'month' };
}

function monthIn(text: string): string | undefined {
  if (!BILL_DATE.test(text)) return undefined;
  const dates = [
    ...[...text.matchAll(/\b(\d{1,2})\/\d{1,2}\/(20\d{2})\b/g)].map((m) => ({ month: Number(m[1]), year: m[2] })),
    ...[...text.matchAll(/\b([a-z]{3})[a-z]*\.? (?:\d{1,2},? )?(20\d{2})\b/gi)].map((m) => ({
      month: MONTHS.indexOf(m[1]!.toLowerCase()) + 1,
      year: m[2],
    })),
  ];
  const [date] = dates;
  if (!date || dates.length > 1 || date.month < 1 || date.month > 12) return undefined;
  return `${date.year}-${String(date.month).padStart(2, '0')}`;
}

/** The one answer on the page. Two different ones: neither. */
function only<T>(answers: (T | undefined)[]): T | undefined {
  const found = answers.filter((answer) => answer !== undefined);
  return new Set(found.map((answer) => JSON.stringify(answer))).size === 1 ? found[0] : undefined;
}

export function billFrom(lines: TextLine[]): BillFields {
  const sure = lines
    .filter(({ words }) => words.every((word) => word.confidence >= MIN_WORD))
    .map(({ words }) => words.map((word) => word.text).join(' '));
  const rate = only(sure.map(rateIn));
  const bill_month = only(sure.map(monthIn));
  return { ...(rate && { rate }), ...(bill_month && { bill_month }) };
}
