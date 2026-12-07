import type { APIRoute } from 'astro';
import { z } from 'zod';
import { MAX_NAMES, matchNames } from '../../../lib/discharge/match';

const Body = z.object({ names: z.array(z.string()).max(MAX_NAMES) });

/** POST {names} → {matches: NameMatches[]}, in the same order. At most MAX_NAMES. Nothing is stored. */
export const POST: APIRoute = async ({ request }) => {
  const body = Body.safeParse(await request.json().catch(() => null));
  if (!body.success) return Response.json({ error: 'bad_request' }, { status: 400 });
  return Response.json({ matches: await matchNames(body.data.names) }, { headers: { 'Cache-Control': 'no-store' } });
};
