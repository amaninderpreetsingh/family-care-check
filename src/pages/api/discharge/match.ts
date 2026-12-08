import type { APIRoute } from 'astro';
import { z } from 'zod';
import { MAX_NAMES, matchNames } from '../../../lib/discharge/match';
import { env } from '../../../lib/env';
import { hashIp } from '../../../lib/guards/limits';

const Body = z.object({ names: z.array(z.string()).max(MAX_NAMES) });

/** A Durable Object counts, because the limits in lib/guards/limits.ts write D1 rows on every check. If it fails, the lookup goes ahead. */
async function underLimit(request: Request): Promise<boolean> {
  try {
    return await env.MATCH_LIMIT.getByName(await hashIp(request.headers.get('CF-Connecting-IP'))).take();
  } catch (error) {
    console.error('discharge match: the rate limit failed', error);
    return true;
  }
}

/** POST {names} → {matches: NameMatches[]}, in the same order. At most MAX_NAMES. The names are never stored. 429 over the limit in lib/guards/match-limit.ts. */
export const POST: APIRoute = async ({ request }) => {
  if (!(await underLimit(request))) return Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '60' } });
  const body = Body.safeParse(await request.json().catch(() => null));
  if (!body.success) return Response.json({ error: 'bad_request' }, { status: 400 });
  return Response.json({ matches: await matchNames(body.data.names) }, { headers: { 'Cache-Control': 'no-store' } });
};
