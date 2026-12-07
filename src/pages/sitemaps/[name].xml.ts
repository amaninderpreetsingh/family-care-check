import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { listSitemap, SITEMAP_SIZE, type SitemapKind } from '../../lib/db/pages';
import { env } from '../../lib/env';
import { STATIC_ROUTES } from '../../lib/seo/static-routes';

interface Entry {
  path: string;
  lastmod?: string;
}

async function entries(name: string): Promise<Entry[]> {
  if (name === 'static') return STATIC_ROUTES.map((path) => ({ path }));
  if (name === 'guides') {
    return (await getCollection('guides')).map(({ id, data }) => ({ path: `/guides/${id}`, lastmod: data.last_reviewed }));
  }
  // California has about 1,200 nursing homes, so snf-ca is always one file.
  const [, kind, page = '1'] = /^(?:(snf-ca)|(?:(rcfe|snf-us|places)-([1-9]\d?)))$/.exec(name)?.filter(Boolean) ?? [];
  if (!kind) return [];
  const rows = await listSitemap(kind as SitemapKind, (Number(page) - 1) * SITEMAP_SIZE);
  return rows.map(({ path, data_changed_at }) => ({ path, lastmod: data_changed_at }));
}

export const GET: APIRoute = async ({ params }) => {
  const urls = await entries(params.name!);
  if (urls.length === 0) return new Response(null, { status: 404 });
  // Paths are slugs, so nothing needs escaping.
  const items = urls
    .map(({ path, lastmod }) => `<url><loc>${env.SITE_URL}${path}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>\n`)
    .join('');
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items}</urlset>\n`,
    { headers: { 'Content-Type': 'application/xml; charset=utf-8' } },
  );
};
