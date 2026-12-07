// The form at /facility-reply/{token}. Answers 201, or {error} with 400 invalid,
// 403 turnstile, 410 expired or 429 rate_limited.
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { guardRequest } from '../../lib/guards/limits';
import { TURNSTILE_FIELD } from '../../lib/guards/turnstile';
import { MAX_REPLY, saveReply } from '../../lib/replies';

const schema = z.object({
  token: z.string().max(100),
  body: z.string().trim().min(1).max(MAX_REPLY),
  [TURNSTILE_FIELD]: z.unknown(),
});

export const POST: APIRoute = async ({ request }) => {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid' }, { status: 400 });
  const { token, body, [TURNSTILE_FIELD]: turnstile } = parsed.data;
  const verdict = await guardRequest(request, { feature: 'facility_reply', token: turnstile });
  if (!verdict.ok) return Response.json({ error: verdict.reason }, { status: verdict.status });
  if (!(await saveReply(token, body))) return Response.json({ error: 'expired' }, { status: 410 });
  return Response.json({ ok: true }, { status: 201 });
};
