import type { APIRoute } from 'astro';
import { getFacilityBySlug } from '../../../lib/db/pages';
import { toFacts } from '../../../lib/discharge/rank';

/** GET ?slug=a → Facts for one place. One at a time, because unpacking a page's record takes CPU. Nothing is stored. */
export const GET: APIRoute = async ({ url }) => {
  let result = await getFacilityBySlug(url.searchParams.get('slug') ?? '');
  if (result?.found === 'alias') result = await getFacilityBySlug(result.slug);
  if (result?.found !== 'page') return Response.json({ error: 'not_found' }, { status: 404 });
  // Browsers may keep it, because it has no text that the owner can hide.
  return Response.json(toFacts(result.page), { headers: { 'Cache-Control': 'public, max-age=3600' } });
};
