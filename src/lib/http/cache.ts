// Keeps rendered pages in the Cache API, so a repeat visit costs no D1 query.
import { waitUntil } from 'cloudflare:workers';
import { env } from '../env';

const NEVER = /^\/(admin|(api|share\/verified|plan\/saved|facility-reply)(\/|$))/;
const TRACKING = /^(utm_.*|gclid|gbraid|wbraid|fbclid|msclkid|mc_[ce]id)$/;

const HOUR = 3600;

function ttl(pathname: string): number {
  // workers.dev has no zone, so publishing new data can't purge these.
  if (/^\/(places|search)(\/|$)/.test(pathname)) return new URL(env.SITE_URL).hostname.endsWith('.workers.dev') ? HOUR : 6 * HOUR;
  if (/^\/(sitemap-index\.xml$|sitemaps\/|data\/index\/)/.test(pathname)) return 24 * HOUR;
  return HOUR;
}

/**
 * The URL a page is stored under. The Cloudflare purge API needs exactly this URL,
 * not the public one:
 *
 *   https://familycarecheck.com/facility/{slug}?fcc-version={CACHE_VERSION}
 *
 * CACHE_VERSION is the deployed git sha. Worker code calls this function. The ETL
 * reads the sha from `version` in GET /api/health.
 *
 * Other parameters are sorted by name, without tracking tags, and fcc-version is
 * last. Facility pages take no query, so each one has a single entry to purge.
 */
export function cacheKey(url: URL): string {
  const key = new URL(url);
  key.hash = '';
  if (url.pathname.startsWith('/facility/')) key.search = '';
  for (const name of new Set(key.searchParams.keys())) {
    if (TRACKING.test(name)) key.searchParams.delete(name);
  }
  key.searchParams.sort();
  key.searchParams.set('fcc-version', env.CACHE_VERSION);
  return key.href;
}

/**
 * Ready-gzipped bodies are stored as plain bytes, with their encoding under this
 * name. Left as Content-Encoding, the runtime gzips them again on the way out.
 */
const STORED_ENCODING = 'x-fcc-encoding';

function withEncoding(body: BodyInit | null, headers: Headers, encoding: string | null): Response {
  if (!encoding) return new Response(body, { headers });
  headers.set('Content-Encoding', encoding);
  return new Response(body, { headers, encodeBody: 'manual' } as ResponseInit);
}

async function read(key: string): Promise<Response | undefined> {
  const stored = await caches.default.match(key).catch(() => undefined);
  if (!stored) return undefined;
  const headers = new Headers(stored.headers);
  const encoding = headers.get(STORED_ENCODING);
  headers.delete(STORED_ENCODING);
  headers.set('x-fcc-cache', 'HIT');
  return withEncoding(stored.body, headers, encoding);
}

async function store(key: string, response: Response, seconds: number): Promise<Response> {
  const body = await response.arrayBuffer();
  const headers = new Headers(response.headers);
  // max-age=0 because a purge can't reach copies in people's browsers.
  headers.set('Cache-Control', `public, max-age=0, s-maxage=${seconds}`);
  const encoding = headers.get('Content-Encoding');
  headers.delete('Content-Encoding');

  const copy = new Response(body, { headers });
  if (encoding) copy.headers.set(STORED_ENCODING, encoding);
  waitUntil(caches.default.put(key, copy).catch(() => console.error('page cache: put failed')));

  headers.set('x-fcc-cache', 'MISS');
  return withEncoding(body, headers, encoding);
}

interface PageRequest {
  request: Request;
  url: URL;
  routePattern: string;
  /** Cookies set with Astro.cookies. They join the response only after middleware. */
  cookies: { headers(): Iterable<string> };
}

export async function withPageCache(
  { request, url, routePattern, cookies }: PageRequest,
  render: () => Promise<Response>,
): Promise<Response> {
  // Off in `npm run dev`, where it would hide your edits.
  if (request.method !== 'GET' || env.ENVIRONMENT === 'local') return render();
  if (NEVER.test(url.pathname) || NEVER.test(routePattern)) return render();
  // Astro picks the route from the decoded path, then resolves any "\" and ".." in
  // `url`. An encoded path could run one page and be stored as another, so only
  // paths that needed no decoding are cached.
  if (new URL(request.url).pathname !== url.pathname) return render();

  const key = cacheKey(url);
  const hit = await read(key);
  if (hit) return hit;

  const response = await render();
  const cacheable =
    response.status === 200 &&
    !response.headers.has('Set-Cookie') &&
    [...cookies.headers()].length === 0 &&
    !/no-store|no-cache|private/i.test(response.headers.get('Cache-Control') ?? '');
  return cacheable ? store(key, response, ttl(url.pathname)) : response;
}
