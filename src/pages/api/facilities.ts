import type { APIRoute } from 'astro';
import { getFacilitiesBySlugs } from '../../lib/db/pages';

/** GET ?slugs=a,b → {items: SearchIndexEntry[]}, at most 20, in the order asked for. */
export const GET: APIRoute = async ({ url }) => {
  const slugs = (url.searchParams.get('slugs') ?? '').split(',').filter(Boolean);
  return Response.json(
    { items: await getFacilitiesBySlugs(slugs) },
    { headers: { 'Cache-Control': 'public, max-age=3600' } },
  );
};
