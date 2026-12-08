import type { APIContext } from 'astro';
import { afterEach, expect, test } from 'vitest';
import staticHeaders from '../../../public/_headers?raw';
import { env } from '../../../src/lib/env';
import { onRequest } from '../../../src/middleware';

const { ENVIRONMENT, FAKE_EXTERNALS, SITE_URL } = env;
afterEach(() => void Object.assign(env, { ENVIRONMENT, FAKE_EXTERNALS, SITE_URL }));

async function get(path: string) {
  const url = new URL(path, 'https://headers.test');
  const context = {
    request: new Request(url),
    url,
    routePattern: url.pathname,
    isPrerendered: false,
    cookies: { headers: () => [].values() },
  } as unknown as APIContext;
  return (await onRequest(context, async () => new Response('ok'))) as Response;
}

/** The headers public/_headers gives a static file, matched the way Cloudflare does. */
function staticHeadersFor(path: string) {
  const headers = new Headers();
  let applies = false;
  for (const line of staticHeaders.split('\n')) {
    if (/^\s*(#|$)/.test(line)) continue;
    if (/^\S/.test(line)) {
      applies = line.endsWith('*') ? path.startsWith(line.slice(0, -1)) : path === line;
    } else if (applies) {
      const colon = line.indexOf(':');
      headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
  }
  return headers;
}

test('pages and static files get the same security headers', async () => {
  const page = (await get('/facility/x')).headers;
  const csp = page.get('content-security-policy')!.split('; ');
  expect(csp).toEqual(
    expect.arrayContaining([
      "default-src 'self'",
      "script-src 'self' 'wasm-unsafe-eval' https://challenges.cloudflare.com https://maps.googleapis.com https://static.cloudflareinsights.com",
      'frame-src https://challenges.cloudflare.com https://www.google.com',
      "connect-src 'self' https://tiles.openfreemap.org https://places.googleapis.com https://maps.googleapis.com https://cloudflareinsights.com",
      "img-src 'self' data: blob: https://*.googleapis.com https://*.gstatic.com https://*.ggpht.com https://*.googleusercontent.com https://tiles.openfreemap.org",
      "worker-src 'self' blob:",
      // React Aria adds a <style> element.
      "style-src 'self' 'unsafe-inline'",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
    ]),
  );
  expect(page.get('strict-transport-security')).toBe('max-age=300');
  expect(page.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  expect(page.get('permissions-policy')).toContain('camera=()');
  expect(page.get('speculation-rules')).toBe('"/speculation-rules.json"');

  const ours = [...page].filter(([name]) => !['cache-control', 'content-type', 'x-fcc-cache'].includes(name));
  expect([...staticHeadersFor('/guides')]).toEqual(ours);
});

test('private and thin pages are noindex, static or not; public pages are not', async () => {
  for (const path of [
    '/api/health', '/admin', '/search', '/compare', '/share', '/share/review', '/plan/result',
    '/plan/saved/abc', '/discharge/check', '/discharge/result', '/discharge/print',
  ]) {
    expect((await get(path)).headers.get('x-robots-tag'), path).toBe('noindex');
    expect(staticHeadersFor(path).get('x-robots-tag'), path).toBe('noindex');
  }
  for (const path of ['/', '/plan', '/discharge', '/discharge/going-home', '/facility/search', '/corrections']) {
    expect((await get(path)).headers.get('x-robots-tag'), path).toBeNull();
    expect(staticHeadersFor(path).get('x-robots-tag'), path).toBeNull();
  }
});

test('every page of the workers.dev preview is noindex, static or not', async () => {
  env.SITE_URL = 'https://family-care-check.example.workers.dev';
  for (const path of ['/', '/facility/x']) expect((await get(path)).headers.get('x-robots-tag'), path).toBe('noindex');
  expect(staticHeaders).toContain('\nhttps://:worker.:account.workers.dev/*\n  X-Robots-Tag: noindex\n');
});

test('the styleguide is 404 on the live site only', async () => {
  expect((await get('/styleguide/base')).status).toBe(200);
  Object.assign(env, { ENVIRONMENT: 'production', FAKE_EXTERNALS: undefined });
  expect((await get('/styleguide/base')).status).toBe(404);
  expect((await get('/facility/live')).status).toBe(200);
});

test('fake outside services on the live site stop every request', async () => {
  Object.assign(env, { ENVIRONMENT: 'production', FAKE_EXTERNALS: '1' });
  for (const path of ['/facility/x', '/api/health', '/admin', '/styleguide/base']) {
    expect((await get(path)).status, path).toBe(500);
  }
});

const DATA_BLOCK = /type="application\/(ld\+)?json"/;

/** Inline code in HTML that the CSP would block. Data blocks such as JSON-LD are fine. */
function inlineCode(html: string): string[] {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, attrs = '', body = '']) => body.trim() && !/\bsrc=/.test(attrs) && !DATA_BLOCK.test(attrs))
    .map(([tag]) => tag);
  return [...scripts, ...(html.match(/<[a-z][^>]*\son[a-z]+=["'][^>]*>/gi) ?? [])];
}

test('no page has inline scripts', () => {
  expect(inlineCode('<script>a()</script><p onclick="b()"></p>')).toHaveLength(2);
  expect(inlineCode('<script type="application/ld+json">{}</script><script src="/a.js"></script>')).toEqual([]);

  // Prerendered pages, when there is a build to look at.
  const built = import.meta.glob<string>('../../../dist/client/**/*.html', { query: '?raw', import: 'default', eager: true });
  for (const [file, html] of Object.entries(built)) expect(inlineCode(html), file).toEqual([]);

  // Sources, which also cover pages the Worker renders. Astro bundles a plain
  // <script>; these are the ways to get an inline one.
  const sources = import.meta.glob<string>('../../../src/**/*.astro', { query: '?raw', import: 'default', eager: true });
  expect(Object.keys(sources).length).toBeGreaterThan(10);
  for (const [file, source] of Object.entries(sources)) {
    const inline = (source.match(/<script\b[^>]*>/g) ?? []).filter(
      (tag) => /is:inline|define:vars|set:html/.test(tag) && !/\bsrc=/.test(tag) && !DATA_BLOCK.test(tag),
    );
    const islands = source.match(/\sclient:(load|idle|visible|media|only)\b/g) ?? [];
    expect([...inline, ...islands], file).toEqual([]);
  }
});
