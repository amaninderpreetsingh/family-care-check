// Correction requests and reports from the form at /correction. Anyone can send one, so
// everything stored here is unchecked, including who it says it is from.
import { z } from 'zod';
import { saveEmail } from '../auth/magic';
import { emailSchema } from '../crypto/email';
import { getFacilityReviews } from '../db/reviews-read';
import { env } from '../env';
import { guardRequest } from '../guards/limits';
import { TURNSTILE_FIELD } from '../guards/turnstile';
import type { SearchIndexEntry } from '../models/pages';

/** correction_requests.field */
export const CORRECTION_FIELDS = {
  contact: 'Name, address or phone number',
  license: 'License, size or owner',
  inspections: 'Inspections, complaints or fines',
  staffing: 'Staffing or quality numbers',
  cost: 'Costs or ways to pay',
  score: 'The score or Medicare stars',
  review_summary: 'The summary of family reviews',
  other: 'Something else',
} as const;

/** reports.reason for an item in the record. */
export const ITEM_REASONS = {
  summary_wrong: 'It doesn’t match the original record',
  record_wrong: 'The original record is wrong',
  wrong_place: 'It’s about a different place',
  personal_info: 'It shows someone’s name or private details',
  other: 'Something else',
} as const;

/** reports.reason for a review. All but the last are removal reasons, so being negative isn't one. */
export const REVIEW_REASONS = {
  names: 'It names a resident or a worker',
  personal_info: 'It has a phone number, address or other contact details',
  health_details: 'It has someone’s private health details',
  threats_hate: 'It has threats or hate',
  profanity: 'It has swearing',
  spam_ads: 'It’s spam or an ad',
  wrong_place: 'It’s about a different place',
  duplicate: 'It’s the same review twice',
  insider: 'It was written by current staff or an owner',
  other: 'It breaks another rule',
} as const;

export const MAX_TEXT = 2000;

const keyOf = <T extends Record<string, string>>(labels: T) => z.enum(Object.keys(labels) as (keyof T & string)[]);
const blankToNull = (value: unknown) => (typeof value === 'string' && value.trim() === '' ? null : value);

const common = { facility: z.string().min(1).max(200), from_facility: z.boolean().default(false) };

export const correctionSchema = z.object({
  ...common,
  field: keyOf(CORRECTION_FIELDS),
  claim: z.string().trim().min(1).max(MAX_TEXT),
  // Admin pages link to it, so never javascript: or data:.
  evidence_url: z.preprocess(blankToNull, z.url({ protocol: /^https?$/ }).max(1000).nullable().default(null)),
  email: z.preprocess(blankToNull, emailSchema.nullable().default(null)),
});

const report = {
  ...common,
  details: z.preprocess(blankToNull, z.string().trim().max(MAX_TEXT).nullable().default(null)),
};
export const reportSchema = z
  .discriminatedUnion('object_type', [
    z.object({ ...report, object_type: z.literal('ai_item'), object_id: z.string().min(1).max(200), reason: keyOf(ITEM_REASONS) }),
    z.object({ ...report, object_type: z.literal('review'), object_id: z.string().regex(/^\d{1,15}$/), reason: keyOf(REVIEW_REASONS) }),
  ])
  .refine(({ reason, details }) => reason !== 'other' || details !== null, { path: ['details'] });

interface Facility {
  facility_id: string;
  slug: string;
  card: string;
}

/** False when there is nothing to attach it to. */
type Save<T> = (input: T, facility: Facility) => Promise<boolean>;

const sender = (fromFacility: boolean) => (fromFacility ? 'facility' : 'user');

export const saveCorrection: Save<z.output<typeof correctionSchema>> = async (input, { facility_id, slug }) => {
  const emailId = input.email && (await saveEmail(input.email));
  await env.DB.prepare(
    `INSERT INTO correction_requests (facility_id, facility_slug, requester, email_id, field, claim, evidence_url)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(facility_id, slug, sender(input.from_facility), emailId, input.field, input.claim, input.evidence_url)
    .run();
  return true;
};

export const saveReport: Save<z.output<typeof reportSchema>> = async (input, { facility_id, slug, card }) => {
  if (input.object_type === 'review') {
    // Only a review the page shows. A different answer for a hidden one would tell people it exists.
    const { capacity } = JSON.parse(card) as SearchIndexEntry;
    const { reviews } = await getFacilityReviews(facility_id, capacity);
    if (!reviews.some(({ id }) => String(id) === input.object_id)) return false;
  }
  await env.DB.prepare(
    `INSERT INTO reports (facility_id, facility_slug, object_type, object_id, reporter, reason, details)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(facility_id, slug, input.object_type, input.object_id, sender(input.from_facility), input.reason, input.details)
    .run();
  return true;
};

/**
 * Answers a JSON POST: 201, or {error} with 400 invalid (and the `fields` to fix),
 * 403 turnstile, 404 not_found or 429 rate_limited.
 */
export async function receive<T extends { facility: string }>(
  request: Request,
  feature: 'corrections' | 'reports',
  schema: z.ZodType<T>,
  save: Save<T>,
): Promise<Response> {
  const body: unknown = await request.json().catch(() => null);
  // Before the guards, so a typo doesn't use up the Turnstile token or the day's limit.
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: 'invalid', fields: parsed.error.issues.map(({ path }) => path.join('.')) }, { status: 400 });
  }
  const verdict = await guardRequest(request, { feature, token: (body as Record<string, unknown>)[TURNSTILE_FIELD] });
  if (!verdict.ok) return Response.json({ error: verdict.reason }, { status: verdict.status });

  const facility = await env.PAGES.prepare('SELECT facility_id, slug, card FROM facility_pages WHERE slug = ?')
    .bind(parsed.data.facility)
    .first<Facility>();
  if (!facility || !(await save(parsed.data, facility))) return Response.json({ error: 'not_found' }, { status: 404 });
  return Response.json({ ok: true }, { status: 201 });
}
