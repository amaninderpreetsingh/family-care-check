import type { APIRoute } from 'astro';
import { z } from 'zod';
import { MAX_NAMES, matchNames } from '../../../lib/discharge/match';
import { env } from '../../../lib/env';
import { hashIp } from '../../../lib/guards/limits';

const Body = z.object({ names: z.array(z.string()).max(MAX_NAMES) });

/** Uses Cloudflare's own counter: the limits in lib/guards write a D1 row per check. If it fails, the lookup goes ahead. */
async function underLimit(request: Request): Promise<boolean> {
  if (!env.MATCH_LIMIT) return true;
  try {
    return (await env.MATCH_LIMIT.limit({ key: await hashIp(request.headers.get('CF-Connecting-IP')) })).success;
  } catch (error) {
    console.error('discharge match: the rate limit failed', error);
    return true;
  }
}

/** POST {names} → {matches: NameMatches[]}, in the same order. At most MAX_NAMES. Nothing is stored. 429 over the limit in wrangler.toml. */
export const POST: APIRoute = async ({ request }) => {
  if (!(await underLimit(request))) return Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '60' } });
  const body = Body.safeParse(await request.json().catch(() => null));
  if (!body.success) return Response.json({ error: 'bad_request' }, { status: 400 });
  return Response.json({ matches: await matchNames(body.data.names) }, { headers: { 'Cache-Control': 'no-store' } });
};
