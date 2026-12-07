// POST multipart/form-data. Every reply is JSON: {submission_id} or {error, message}, where message is for the page.
//
//   New:        draft (ShareDraft as JSON), email, cf-turnstile-response, bill (JPEG, optional)
//   Send again: submission_id, email, cf-turnstile-response
//
// A reply must never tell whether an address has written a review: a facility could type in
// the addresses of its residents' families to find out who did. Only the inbox gets that answer.
import { waitUntil } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { issueMagicLink } from '../../lib/auth/magic';
import { emailSchema, hashEmail } from '../../lib/crypto/email';
import { EmailCapError, sendEmail, takeEmail } from '../../lib/email/resend';
import { alreadyReviewedEmail } from '../../lib/email/templates';
import { env } from '../../lib/env';
import { canSendEmail, guardRequest, reserveStorage } from '../../lib/guards/limits';
import { TURNSTILE_FIELD } from '../../lib/guards/turnstile';
import { reportError } from '../../lib/observability/sentry';
import { isDisposable } from '../../lib/share/disposable';
import { findFacility, isPendingFor, storePending } from '../../lib/share/store';
import { parseDraft } from '../../lib/share/validate';

const MAX_PHOTO = 5_000_000;
const MAX_BODY = MAX_PHOTO + 100_000;

const ERRORS = {
  too_large: [413, 'The photo is too big. Try another photo, or send your review without it.'],
  invalid: [400, 'Some answers are missing or not valid. Go back and check them.'],
  photo: [400, 'We couldn’t use this photo. Try another photo, or send your review without it.'],
  email: [400, 'Enter an email address like name@example.com'],
  disposable_email: [400, 'This looks like a temporary email address. Enter one you will keep.'],
  insider: [403, 'Staff and owners can’t review their own place.'],
  turnstile: [403, 'We couldn’t check that you’re a person. Try again.'],
  rate_limited: [429, 'We can’t take more reviews right now. Try again tomorrow.'],
  over_budget: [503, 'We can’t take more reviews right now. Try again tomorrow.'],
  email_cap: [503, 'We can’t send emails right now. Please try again tomorrow.'],
  photo_storage: [503, 'We can’t take photos right now. You can send your review without it.'],
  email_failed: [502, 'We couldn’t send the email. Try again later.'],
} as const;

function fail(error: keyof typeof ERRORS): Response {
  const [status, message] = ERRORS[error];
  return Response.json({ error, message }, { status });
}

/** A new review takes more database work than a second one. Waiting out the difference hides which it was. */
const MIN_REPLY_MS = 1500;

const isJpeg = (bytes: Uint8Array) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;

/** Runs after the reply, so it can't change how long the reply takes. */
function later(work: Promise<unknown>) {
  waitUntil(work.catch((error: unknown) => reportError(error, { method: 'POST', route: '/api/share' })));
}

export const POST: APIRoute = async ({ request }) => {
  // Browsers always send the length of a form. Without it, a huge body would fill the Worker's memory.
  const length = Number(request.headers.get('Content-Length') ?? NaN);
  if (!(length <= MAX_BODY)) return fail('too_large');
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail('invalid');
  }

  const parsedEmail = emailSchema.safeParse(form.get('email'));
  if (!parsedEmail.success) return fail('email');
  const email = parsedEmail.data;
  const emailHmac = await hashEmail(email);
  const token = form.get(TURNSTILE_FIELD);

  const again = form.get('submission_id');
  if (typeof again === 'string') {
    // The facility limit was checked when the review came in. Checking it here would show which submissions exist.
    const verdict = await guardRequest(request, { feature: 'share', token, emailHmac, facilityId: null });
    if (!verdict.ok) return fail(verdict.reason);
    if (!(await canSendEmail())) return fail('email_cap');
    // Without a send it still uses one of the day's emails. Otherwise, how soon the cap is reached would give the answer.
    later(
      isPendingFor(again, emailHmac).then((pending) =>
        pending ? issueMagicLink({ email, purpose: 'share', subjectId: again }) : takeEmail(),
      ),
    );
    return Response.json({ submission_id: again });
  }

  const submission = parseDraft(form.get('draft'));
  if (!submission) return fail('invalid');
  if (submission.insider) return fail('insider');
  // A photo left over from a price the family skipped isn't kept.
  const photo = submission.price ? form.get('bill') : null;
  let jpeg: Uint8Array<ArrayBuffer> | null = null;
  if (photo !== null) {
    if (typeof photo === 'string') return fail('photo');
    if (photo.size > MAX_PHOTO) return fail('too_large');
    jpeg = new Uint8Array(await photo.arrayBuffer());
    if (!isJpeg(jpeg)) return fail('photo');
  }
  if (await isDisposable(email)) return fail('disposable_email');
  const facility = await findFacility(submission.slug);
  if (!facility) return fail('invalid');

  const verdict = await guardRequest(request, { feature: 'share', token, emailHmac, facilityId: facility.facility_id });
  if (!verdict.ok) return fail(verdict.reason);
  if (!(await canSendEmail())) return fail('email_cap');
  // The space stays taken until the nightly count, even if the photo is deleted below. Giving it
  // back at once would show, near the cap, that the address already has a review.
  if (jpeg && !(await reserveStorage(jpeg.length))) return fail('photo_storage');

  const id = crypto.randomUUID();
  const billKey = jpeg && `bills/${id}.jpg`;
  // Uploaded before the 12-month check, so a reply with a photo takes as long either way.
  if (jpeg && billKey) await env.PRIVATE.put(billKey, jpeg, { httpMetadata: { contentType: 'image/jpeg' } });
  // Started after the upload, or a slow one would use it up.
  const minimum = new Promise((resolve) => setTimeout(resolve, env.FAKE_EXTERNALS ? 0 : MIN_REPLY_MS));
  const stored = await storePending({ id, email, facility, review: submission.review, price: submission.price, billKey });
  if (!stored && billKey) later(env.PRIVATE.delete(billKey));

  try {
    if (stored) await issueMagicLink({ email, purpose: 'share', subjectId: id });
    else await sendEmail(email, alreadyReviewedEmail(new URL('/review-guidelines', env.SITE_URL)));
  } catch (error) {
    // The browser keeps the answers, so the family can send them again. What was stored is never confirmed.
    reportError(error, { method: 'POST', route: '/api/share' });
    await minimum;
    return fail(error instanceof EmailCapError ? 'email_cap' : 'email_failed');
  }
  await minimum;
  return Response.json({ submission_id: id });
};
