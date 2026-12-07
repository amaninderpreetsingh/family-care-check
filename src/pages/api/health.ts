import type { APIRoute } from 'astro';
import { env } from '../../lib/env';

/** 200 when both databases answer, 503 when either doesn't. */
export const GET: APIRoute = async () => {
  const results = await Promise.allSettled(
    [env.PAGES, env.DB].map(async (db) => db.prepare('SELECT 1').first()),
  );
  const ok = results.every((r) => r.status === 'fulfilled');
  return Response.json(
    { ok, version: env.CACHE_VERSION },
    { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } },
  );
};
