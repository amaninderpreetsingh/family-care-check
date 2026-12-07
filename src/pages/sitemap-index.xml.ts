import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { countSitemap, SITEMAP_SIZE, type SitemapKind } from '../lib/db/pages';
import { env } from '../lib/env';

/** Lists the sitemaps that have pages. The soft launch (INDEXING=facilities) leaves out our own articles. */
export const GET: APIRoute = async () => {
  const counts = await countSitemap();
  const numbered = (kind: SitemapKind) =>
    Array.from({ length: Math.ceil(counts[kind] / SITEMAP_SIZE) }, (_, i) => `${kind}-${i + 1}`);

  const names = [
    ...(env.INDEXING === 'facilities' ? [] : ['static', ...((await getCollection('guides')).length > 0 ? ['guides'] : [])]),
    ...numbered('rcfe'),
    ...(counts['snf-ca'] > 0 ? ['snf-ca'] : []),
    ...numbered('snf-us'),
    ...numbered('places'),
  ];
  const items = names.map((name) => `<sitemap><loc>${env.SITE_URL}/sitemaps/${name}.xml</loc></sitemap>\n`).join('');
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items}</sitemapindex>\n`,
    { headers: { 'Content-Type': 'application/xml; charset=utf-8' } },
  );
};
