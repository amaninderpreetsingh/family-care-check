// Turns the browser's ShareDraft into database values. Nothing in the draft is trusted:
// the browser's own checks are only there to help people.
import { z } from 'zod';
import type { PriceReportRow, Ratings, ReviewRow } from '../models/app';

type ReviewValues = Pick<
  ReviewRow,
  'relationship' | 'from_year' | 'to_year' | 'ratings_json' | 'would_choose_again' | 'body' | 'tip' | 'display_name' | 'show_after'
>;
type PriceValues = Pick<
  PriceReportRow,
  'stay_type' | 'rate_cents' | 'rate_period' | 'extra_cents' | 'payer' | 'last_increase' | 'bill_month'
>;
export interface Submission {
  slug: string;
  /** Works for the place or owns part of it, so the review can't be taken. */
  insider: boolean;
  review: ReviewValues;
  /** null: the family skipped the price. */
  price: PriceValues | null;
}

/** "After the move-out", until the writer confirms a date. */
const AFTER_MOVE_OUT = '9999-12-31';

const year = z.number().int().min(1950).refine((value) => value <= new Date().getFullYear());
const dollars = z.number().min(0).max(100_000);
const rating = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]).nullish();
/** Optional text. Blank becomes null. */
const line = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((text) => text || null);

const price = z.object({
  stay: z.enum(['long_term', 'rehab', 'assisted_living', 'memory_care']).optional(),
  rate: z.object({ amount: dollars, per: z.enum(['day', 'month']) }).optional(),
  extra_charges: dollars.optional(),
  who_paid: z.enum(['own_money', 'medi_cal', 'medicare', 'insurance', 'mix']).optional(),
  last_increase: z.object({ amount: dollars, unit: z.enum(['percent', 'dollars']) }).optional(),
  bill_month: z
    .string()
    .regex(/^20\d{2}-(0[1-9]|1[0-2])$/)
    .optional(),
});

const draft = z
  .object({
    facility: z.object({ slug: z.string().min(1).max(200) }),
    relationship: z.enum(['resident', 'family', 'former_staff', 'other']),
    insider: z.boolean().default(false),
    from_year: year,
    to_year: z.union([year, z.literal('now')]),
    ratings: z
      .object({ care: rating, staff: rating, communication: rating, cleanliness: rating, food: rating, safety: rating })
      .default({}),
    choose_again: z.enum(['yes', 'not_sure', 'no']),
    price: price.nullish(),
    // The review checks hold anything over 10,000 characters.
    review_text: z.string().trim().min(1).max(10_000),
    tip: line(500),
    show_as: z.enum(['anonymous', 'named']).default('anonymous'),
    first_name: line(40),
    relation: line(40),
    publish: z.enum(['when_checked', 'after_move_out']).default('when_checked'),
  })
  .refine((d) => d.to_year === 'now' || d.to_year >= d.from_year)
  .refine((d) => d.show_as === 'anonymous' || d.first_name !== null);

const cents = (amount: number | undefined) => (amount === undefined ? null : Math.round(amount * 100));

function priceValues(p: z.output<typeof price>): PriceValues {
  const increase = p.last_increase;
  return {
    stay_type: p.stay === 'rehab' ? 'short_term_rehab' : (p.stay ?? null),
    rate_cents: cents(p.rate?.amount),
    rate_period: p.rate?.per ?? null,
    extra_cents: cents(p.extra_charges),
    payer: p.who_paid ?? null,
    last_increase: increase ? (increase.unit === 'percent' ? `${increase.amount}%` : `$${increase.amount}`) : null,
    bill_month: p.bill_month ?? null,
  };
}

/** Null when an answer is missing or isn't one the form can give. */
export function parseDraft(json: unknown): Submission | null {
  if (typeof json !== 'string') return null;
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return null;
  }
  const parsed = draft.safeParse(data);
  if (!parsed.success) return null;
  const d = parsed.data;
  const ratings = Object.fromEntries(Object.entries(d.ratings).filter(([, value]) => value != null)) as Ratings;
  return {
    slug: d.facility.slug,
    insider: d.insider || (d.relationship === 'former_staff' && d.to_year === 'now'),
    review: {
      relationship: d.relationship === 'family' ? 'family_friend' : d.relationship,
      from_year: d.from_year,
      to_year: d.to_year === 'now' ? null : d.to_year,
      ratings_json: JSON.stringify(ratings),
      would_choose_again: d.choose_again,
      body: d.review_text,
      tip: d.tip,
      // Anonymous wins over a name left in the draft.
      display_name: d.show_as === 'named' ? [d.first_name, d.relation].filter(Boolean).join(', ') : null,
      show_after: d.publish === 'after_move_out' ? AFTER_MOVE_OUT : null,
    },
    price: d.price ? priceValues(d.price) : null,
  };
}
