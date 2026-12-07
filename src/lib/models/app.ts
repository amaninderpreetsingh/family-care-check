// Types for the APP database. Tables and column notes: migrations/app/0001_init.sql.
import { z } from 'zod';

const count = z.number().int().nonnegative();
const limit = z.object({ max: count, per: z.enum(['hour', 'day']) });

/** Every row in `config`. Admin edits must pass these too. */
export const configSchemas = {
  'cap.web_reviews': count,
  'cap.discharge': count,
  'cap.bills': count,
  'cap.emails': count,
  'cap.stored_bytes': count,
  'limit.web_reviews.ip': limit,
  'limit.discharge.ip': limit,
  'limit.share.ip': limit,
  'limit.share.email': limit,
  'limit.share.facility': limit,
  'limit.plan_save.ip': limit,
  'limit.plan_save.email': limit,
  'limit.corrections.ip': limit,
  'limit.reports.ip': limit,
  'limit.facility_reply.ip': limit,
  spike: z.object({
    max_24h: count,
    min_count: count,
    mean_multiple: z.number().positive(),
    mean_days: z.number().int().positive(),
  }),
  small_home: z.object({ max_beds: count, min_reports: count }),
};
export type ConfigKey = keyof typeof configSchemas;
export type ConfigValue<K extends ConfigKey> = z.output<(typeof configSchemas)[K]>;

/** Features with a daily cap (`cap.*`). */
export type BudgetFeature = 'web_reviews' | 'discharge' | 'bills';

export type ReviewStatus = 'pending' | 'awaiting_checks' | 'published' | 'held_spike' | 'held_checks' | 'removed';
export type ReplyStatus = Exclude<ReviewStatus, 'pending' | 'held_spike'>;
/** Being negative is not a reason. */
export type RemovalReason =
  | 'names'
  | 'personal_info'
  | 'health_details'
  | 'threats_hate'
  | 'profanity'
  | 'spam_ads'
  | 'wrong_place'
  | 'insider'
  | 'duplicate'
  | 'author_request';

export interface EmailRow {
  id: number;
  email_hmac: string;
  email_ciphertext: string | null;
  verified_at: string | null;
  last_active_at: string | null;
  deleted_at: string | null;
  created_at: string;
}

export interface MagicTokenRow {
  token_sha256: string;
  email_id: number;
  purpose: 'share' | 'plan' | 'facility_reply';
  subject_id: string;
  expires_at: string;
  used_at: string | null;
  created_at: string;
}

/** Columns that reviews and price reports share. */
interface SubmissionRow {
  id: number;
  submission_id: string;
  facility_id: string;
  facility_slug: string;
  email_id: number | null;
  show_after: string | null;
  status: ReviewStatus;
  removal_reason: RemovalReason | null;
  checks_json: string | null;
  verified_at: string | null;
  published_at: string | null;
  /** 1 = made-up local fixture. */
  is_test: 0 | 1;
  created_at: string;
}

export interface ReviewRow extends SubmissionRow {
  relationship: 'resident' | 'family_friend' | 'former_staff' | 'other';
  from_year: number | null;
  to_year: number | null;
  /** JSON of Ratings. */
  ratings_json: string;
  would_choose_again: 'yes' | 'not_sure' | 'no' | null;
  body: string;
  tip: string | null;
  display_name: string | null;
}

export type Ratings = Partial<
  Record<'care' | 'staff' | 'communication' | 'cleanliness' | 'food' | 'safety', 1 | 2 | 3 | 4 | 5>
>;

export interface PriceReportRow extends SubmissionRow {
  stay_type: 'long_term' | 'short_term_rehab' | 'assisted_living' | 'memory_care' | null;
  rate_cents: number | null;
  rate_period: 'day' | 'month' | null;
  extra_cents: number | null;
  payer: 'own_money' | 'medi_cal' | 'medicare' | 'insurance' | 'mix' | null;
  last_increase: string | null;
  bill_month: string | null;
  bill_r2_key: string | null;
  bill_verified: 0 | 1;
  extraction_json: string | null;
}

export interface ReviewSummaryRow {
  facility_id: string;
  summary_json: string;
  review_count: number;
  model: string;
  generated_at: string;
}

export interface FacilityContactRow {
  id: number;
  facility_id: string;
  facility_slug: string;
  contact_name: string;
  contact_role: string | null;
  email_id: number | null;
  code_sha256: string | null;
  code_expires_at: string | null;
  verified_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface FacilityReplyRow {
  id: number;
  review_id: number;
  contact_id: number | null;
  body: string;
  status: ReplyStatus;
  removal_reason: Exclude<RemovalReason, 'insider' | 'duplicate'> | null;
  checks_json: string | null;
  published_at: string | null;
  created_at: string;
}

export interface ReportRow {
  id: number;
  facility_id: string | null;
  facility_slug: string | null;
  object_type: 'page' | 'ai_item' | 'review' | 'price_report' | 'facility_reply';
  object_id: string | null;
  reporter: 'user' | 'facility';
  reason: string;
  details: string | null;
  status: 'open' | 'resolved' | 'dismissed';
  resolution: string | null;
  resolved_at: string | null;
  created_at: string;
}

export interface CorrectionRequestRow {
  id: number;
  facility_id: string;
  facility_slug: string;
  requester: 'user' | 'facility';
  email_id: number | null;
  field: string;
  claim: string;
  evidence_url: string | null;
  status: 'open' | 'corrected' | 'declined';
  public_note: string | null;
  resolved_at: string | null;
  created_at: string;
}

export interface SuppressionRow {
  id: number;
  facility_id: string;
  object_type: 'ai_item' | 'review' | 'price_report' | 'facility_reply' | 'review_summary';
  object_id: string;
  /** A RemovalReason, except for ai_item and review_summary (free text). */
  reason: string;
  created_at: string;
  lifted_at: string | null;
}

export interface ModerationLogRow {
  id: number;
  at: string;
  actor: string;
  object_type: string;
  object_id: string;
  facility_id: string | null;
  action: string;
  reason: string | null;
  details_json: string | null;
}

export interface BudgetCounterRow {
  day: string;
  feature: BudgetFeature;
  count: number;
  cost_micro_usd: number;
}

export interface SavedPlanRow {
  id: string;
  email_id: number;
  token_sha256: string;
  plan_json: string;
  created_at: string;
  expires_at: string;
}

export interface UploadRow {
  id: number;
  source: 'hcai' | 'dhcs' | 'cdph_listing';
  r2_key: string;
  filename: string;
  sha256: string;
  size_bytes: number;
  status: 'uploaded' | 'processed' | 'failed';
  error: string | null;
  uploaded_at: string;
  processed_at: string | null;
}

export interface DevOutboxRow {
  id: number;
  to_email: string;
  subject: string;
  text: string;
  html: string | null;
  created_at: string;
}
