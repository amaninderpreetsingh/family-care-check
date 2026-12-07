// What a facility page shows from APP: our reviews, prices and summary. One D1 query. Nothing here writes.
import { env } from '../env';
import { configSchemas, type PriceReportRow, type Ratings, type RemovalReason, type ReviewRow } from '../models/app';

/** Only what the public may see: no email, submission or check columns, and no exact dates. */
export interface PublicReview
  extends Pick<
    ReviewRow,
    'id' | 'relationship' | 'from_year' | 'to_year' | 'would_choose_again' | 'body' | 'tip' | 'display_name'
  > {
  ratings: Ratings;
  bill_verified: boolean;
  /** The facility's reply. */
  reply: string | null;
}

/** Whole dollars, rounded outward, so low < high even for one report. */
export interface PriceRange {
  stay_type: PriceReportRow['stay_type'];
  period: 'day' | 'month';
  low: number;
  high: number;
  families: number;
  /** How many of those families showed a bill. */
  bill_verified: number;
}

export interface FacilityReviews {
  /** A small home without enough reports yet: reviews, prices and summary are left out. */
  too_few_reports: boolean;
  /** How many families a small home needs, from config. */
  min_reports: number;
  /** Newest first. */
  reviews: PublicReview[];
  prices: PriceRange[];
  summary: { content: unknown; review_count: number; generated_at: string } | null;
  /** Removed or suppressed reviews by reason. */
  removed: Partial<Record<RemovalReason, number>>;
  /** New reviews are on hold because of unusual activity. */
  held: boolean;
}

const visible = (table: 'reviews' | 'price_reports', type: 'review' | 'price_report') =>
  `SELECT *, coalesce('email ' || email_id, submission_id) AS family FROM ${table} t
   WHERE facility_id = ?1 AND status = 'published' AND (show_after IS NULL OR show_after <= ?2)
     AND NOT EXISTS (SELECT 1 FROM hidden WHERE object_type = '${type}' AND object_id = CAST(t.id AS TEXT))`;

// A price of 0 means someone else paid, so it isn't a price.
// The summary may quote its reviews. It needs review_count of them, from when it was written, still visible.
// (-8 hours: the California day, or the day before in the first hour of a summer day.)
const SQL = `
WITH hidden AS (SELECT object_type, object_id, reason FROM suppressions WHERE facility_id = ?1 AND lifted_at IS NULL),
  shown AS (${visible('reviews', 'review')}),
  priced AS (${visible('price_reports', 'price_report')})
SELECT
  (SELECT value_json FROM config WHERE key = 'small_home') AS small_home,
  (SELECT count(*) FROM (SELECT family FROM shown UNION SELECT family FROM priced)) AS families,
  (SELECT json_group_array(json_object(
      'id', id, 'relationship', relationship, 'from_year', from_year, 'to_year', to_year, 'ratings', json(ratings_json),
      'would_choose_again', would_choose_again, 'body', body, 'tip', tip, 'display_name', display_name,
      'bill_verified', json(iif(EXISTS (
        SELECT 1 FROM priced p WHERE p.submission_id = s.submission_id AND p.bill_verified = 1), 'true', 'false')),
      'reply', (SELECT f.body FROM facility_replies f WHERE f.review_id = s.id AND f.status = 'published'
        AND NOT EXISTS (SELECT 1 FROM hidden WHERE object_type = 'facility_reply' AND object_id = CAST(f.id AS TEXT)))
    ) ORDER BY published_at DESC, id DESC) FROM shown s) AS reviews,
  (SELECT json_group_array(json_object('stay_type', stay_type, 'period', rate_period, 'min_cents', min_cents,
      'max_cents', max_cents, 'families', families, 'bill_verified', verified) ORDER BY families DESC, stay_type, rate_period)
    FROM (SELECT stay_type, rate_period, min(rate_cents) AS min_cents, max(rate_cents) AS max_cents,
        count(DISTINCT family) AS families, count(DISTINCT iif(bill_verified = 1, family, NULL)) AS verified
      FROM priced WHERE rate_cents > 0 GROUP BY stay_type, rate_period)) AS prices,
  (SELECT json_object('content', json(summary_json), 'review_count', review_count, 'generated_at', generated_at)
    FROM review_summaries r WHERE facility_id = ?1
      AND NOT EXISTS (SELECT 1 FROM hidden WHERE object_type = 'review_summary')
      AND review_count <= (SELECT count(*) FROM shown WHERE published_at <= r.generated_at
        AND (show_after IS NULL OR show_after <= date(r.generated_at, '-8 hours')))) AS summary,
  (SELECT json_group_object(reason, n) FROM (
    SELECT reason, count(*) AS n FROM (
      SELECT CASE status WHEN 'removed' THEN removal_reason WHEN 'published' THEN
        (SELECT reason FROM hidden WHERE object_type = 'review' AND object_id = CAST(r.id AS TEXT)) END AS reason
      FROM reviews r WHERE facility_id = ?1)
    WHERE reason IS NOT NULL GROUP BY reason)) AS removed,
  EXISTS (SELECT 1 FROM reviews WHERE facility_id = ?1 AND status = 'held_spike') AS held`;

interface Row {
  small_home: string | null;
  families: number;
  reviews: string;
  prices: string;
  summary: string | null;
  removed: string;
  held: 0 | 1;
}
type PriceGroup = Omit<PriceRange, 'low' | 'high'> & { min_cents: number; max_cents: number };

// The date in California. In UTC, a review would appear the afternoon before its day.
const californiaDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
});

/** Ranges start and end on a multiple of this many dollars. */
const STEP = { day: 25, month: 500 };

function toRange({ min_cents, max_cents, ...group }: PriceGroup): PriceRange {
  const step = STEP[group.period];
  const down = (cents: number) => Math.floor(cents / 100 / step) * step;
  return { ...group, low: down(min_cents), high: down(max_cents) + step };
}

/** beds is FacilityPage.capacity. Unknown counts as a small home, the private choice. */
export async function getFacilityReviews(facilityId: string, beds: number | null, now = new Date()): Promise<FacilityReviews> {
  const row = (await env.DB.prepare(SQL).bind(facilityId, californiaDay.format(now)).first<Row>())!;
  if (row.small_home === null) throw new Error('config row missing: small_home');
  const { max_beds, min_reports } = configSchemas.small_home.parse(JSON.parse(row.small_home));

  const tooFew = (beds === null || beds <= max_beds) && row.families < min_reports;
  return {
    too_few_reports: tooFew,
    min_reports,
    reviews: tooFew ? [] : (JSON.parse(row.reviews) as PublicReview[]),
    prices: tooFew ? [] : (JSON.parse(row.prices) as PriceGroup[]).map(toRange),
    summary: tooFew || row.summary === null ? null : (JSON.parse(row.summary) as FacilityReviews['summary']),
    removed: JSON.parse(row.removed) as FacilityReviews['removed'],
    held: row.held === 1,
  };
}
