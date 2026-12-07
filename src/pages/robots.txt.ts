import type { APIRoute } from 'astro';
import { env } from '../lib/env';

const PRIVATE = ['/api/', '/admin', '/share/', '/plan/', '/compare', '/search', '/styleguide'];

export const GET: APIRoute = () => {
  const lines =
    env.INDEXING === 'off'
      ? ['Disallow: /']
      : [...PRIVATE.map((path) => `Disallow: ${path}`), '', `Sitemap: ${env.SITE_URL}/sitemap-index.xml`];
  return new Response(['User-agent: *', ...lines, ''].join('\n'), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
