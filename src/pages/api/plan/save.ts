// POST JSON {email, plan, cf-turnstile-response}. Replies 201, or {error, message}, where message is for the page.
import type { APIRoute } from 'astro';
import { emailSchema, hashEmail } from '../../../lib/crypto/email';
import { EmailCapError } from '../../../lib/email/resend';
import { canSendEmail, guardRequest } from '../../../lib/guards/limits';
import { TURNSTILE_FIELD } from '../../../lib/guards/turnstile';
import { reportError } from '../../../lib/observability/sentry';
import { savedPlanSchema, savePlan } from '../../../lib/plan/saved';

/** A plan is under 1 kB and a Turnstile token at most 2 kB. */
const MAX_BODY = 10_000;

const ERRORS = {
  invalid: [400, 'We couldn’t read your plan. Go back to the plan, check your answers, then try again.'],
  email: [400, 'Enter an email address like name@example.com'],
  turnstile: [403, 'We couldn’t check that you’re a person. Try again.'],
  rate_limited: [429, 'We can’t send more links today. Try again tomorrow.'],
  over_budget: [503, 'We can’t send more links today. Try again tomorrow.'],
  email_cap: [503, 'We can’t send emails right now. Please try again tomorrow.'],
  email_failed: [502, 'We couldn’t send the email. Try again later.'],
} as const;

function fail(error: keyof typeof ERRORS): Response {
  const [status, message] = ERRORS[error];
  return Response.json({ error, message }, { status });
}

export const POST: APIRoute = async ({ request }) => {
  // Browsers always send the length.
  const length = Number(request.headers.get('Content-Length') ?? NaN);
  if (!(length <= MAX_BODY)) return fail('invalid');
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;

  // Before the guards, so a typo doesn't use up the day's limit.
  const plan = savedPlanSchema.safeParse(body?.plan);
  if (!plan.success) return fail('invalid');
  const email = emailSchema.safeParse(body?.email);
  if (!email.success) return fail('email');

  const verdict = await guardRequest(request, {
    feature: 'plan_save',
    token: body?.[TURNSTILE_FIELD],
    emailHmac: await hashEmail(email.data),
  });
  if (!verdict.ok) return fail(verdict.reason);
  if (!(await canSendEmail())) return fail('email_cap');

  try {
    await savePlan(email.data, plan.data);
  } catch (error) {
    reportError(error, { method: 'POST', route: '/api/plan/save' });
    return fail(error instanceof EmailCapError ? 'email_cap' : 'email_failed');
  }
  return Response.json({ ok: true }, { status: 201 });
};
