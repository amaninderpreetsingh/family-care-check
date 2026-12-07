import type { APIRoute } from 'astro';
import { getSearchChunkGzip } from '../../../lib/db/pages';

/** A SearchChunk, sent as the gzip bytes D1 holds. */
export const GET: APIRoute = async ({ params }) => {
  const gzip = await getSearchChunkGzip(params.key!);
  if (!gzip) return Response.json({ error: 'not_found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  return new Response(gzip, {
    headers: {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
      // Nothing in the browser: a purge can't reach it.
      'Cache-Control': 'public, max-age=0, s-maxage=86400',
    },
    encodeBody: 'manual',
  } as ResponseInit);
};
