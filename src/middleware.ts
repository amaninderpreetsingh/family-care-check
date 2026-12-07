// Runs before every page and API route the Worker renders. Static files and
// prerendered pages skip the Worker; public/_headers covers those.
import { defineMiddleware } from 'astro:middleware';
import { hasAccess } from './lib/auth/access';
import { env } from './lib/env';
import { withPageCache } from './lib/http/cache';
import { withSecurityHeaders } from './lib/http/headers';
import { reportError } from './lib/observability/sentry';

export const onRequest = defineMiddleware(async (context, next) => {
  const { request, url, routePattern } = context;
  const isUnder = (prefix: string) => url.pathname.startsWith(prefix) || routePattern.startsWith(prefix);
  const isAdmin = isUnder('/admin');
  const isStyleguide = isUnder('/styleguide');
  const isLive = env.ENVIRONMENT === 'production';
  const fakesOnLiveSite = isLive && Boolean(env.FAKE_EXTERNALS);

  // At build time, and in dev. An error here stops the build.
  if (context.isPrerendered) {
    if (fakesOnLiveSite) throw new Error('FAKE_EXTERNALS is set in a build for the live site');
    if (isAdmin || isStyleguide) throw new Error(`Don't prerender ${routePattern}: anyone could open it`);
    return next();
  }

  const send = (response: Response) => withSecurityHeaders(response, url.pathname);

  if (fakesOnLiveSite) return send(new Response('Server misconfigured', { status: 500 }));
  if (isAdmin && !(await hasAccess(request))) return send(new Response('Forbidden', { status: 403 }));
  // Astro also answers at /x.html and /x/index.html, which would dodge the cache,
  // purge and noindex rules.
  if (url.pathname.endsWith('.html')) {
    const clean = new URL(url);
    clean.pathname = url.pathname.replace(/(\/index)?\.html$/, '');
    return send(new Response(null, { status: 308, headers: { Location: clean.href } }));
  }
  // Astro fills a 404 or 500 that has no body with the 404 or 500 page.
  if (isLive && isStyleguide) return send(new Response(null, { status: 404 }));

  try {
    const response = await withPageCache(context, async () => {
      const page = await next();
      if (!page.body || !page.headers.get('Content-Type')?.startsWith('text/html')) return page;
      // Astro streams. Waiting for the whole page turns an error halfway through
      // into a 500 instead of half a page.
      return new Response(await page.arrayBuffer(), page);
    });
    return send(response);
  } catch (error) {
    // Keep Astro's error overlay in `npm run dev`.
    if (env.ENVIRONMENT === 'local') throw error;
    reportError(error, { method: request.method, route: routePattern });
    return send(new Response(null, { status: 500 }));
  }
});
