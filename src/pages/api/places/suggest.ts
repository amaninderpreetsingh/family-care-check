import type { APIRoute } from 'astro';
import { suggest } from '../../../lib/search/resolve';

/** GET ?q= → {items: Suggestion[]}, for the place field. */
export const GET: APIRoute = async ({ url }) =>
  Response.json(
    { items: await suggest(url.searchParams.get('q') ?? '') },
    { headers: { 'Cache-Control': 'public, max-age=3600' } },
  );
