import type { APIRoute } from 'astro';
import { resolveSearch } from '../../../lib/search/resolve';

/** GET ?q= → Resolved. kind 'none' when nothing matches. */
export const GET: APIRoute = async ({ url }) =>
  Response.json(await resolveSearch(url.searchParams.get('q') ?? ''), {
    headers: { 'Cache-Control': 'public, max-age=3600' },
  });
