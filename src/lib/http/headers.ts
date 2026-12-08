// Security headers for pages the Worker renders. Static files get the same ones
// from public/_headers: change both together (headers.test.ts compares them).
import { env } from '../env';

const CSP = [
  "default-src 'self'",
  // 'wasm-unsafe-eval' is for on-device OCR (Tesseract).
  "script-src 'self' 'wasm-unsafe-eval' https://challenges.cloudflare.com https://maps.googleapis.com https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://*.googleapis.com https://*.gstatic.com https://*.ggpht.com https://*.googleusercontent.com https://tiles.openfreemap.org",
  "font-src 'self'",
  "connect-src 'self' https://tiles.openfreemap.org https://places.googleapis.com https://maps.googleapis.com https://cloudflareinsights.com",
  'frame-src https://challenges.cloudflare.com https://www.google.com',
  // OCR and the map.
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  'upgrade-insecure-requests',
].join('; ');

const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  // Short on purpose. Raise it once HTTPS works on every subdomain.
  'Strict-Transport-Security': 'max-age=300',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  // No interest-cohort or browsing-topics: browsers dropped both.
  'Permissions-Policy': 'geolocation=(self), camera=(), microphone=(), payment=(), usb=()',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Speculation-Rules': '"/speculation-rules.json"',
};

const NOINDEX =
  /^\/(api|admin|search|compare|share|correction|facility-reply|plan\/(result|print|saved)|discharge\/(check|result|print))(\/|$)/;

/** The public preview on workers.dev is never indexed. public/_headers has the same rule. */
const isPreview = () => new URL(env.SITE_URL).hostname.endsWith('.workers.dev');

/**
 * Sets headers in place when it can. Rebuilding a response loses
 * `encodeBody: 'manual'`, and a ready-gzipped body would be gzipped twice.
 */
export function withHeaders(response: Response, headers: Record<string, string>): Response {
  try {
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    return response;
  } catch {
    // Redirects and responses from fetch or the cache are read-only.
    const copy = new Response(response.body, response);
    for (const [name, value] of Object.entries(headers)) copy.headers.set(name, value);
    return copy;
  }
}

export function withSecurityHeaders(response: Response, pathname: string): Response {
  return withHeaders(response, {
    ...SECURITY_HEADERS,
    ...((NOINDEX.test(pathname) || isPreview()) && { 'X-Robots-Tag': 'noindex' }),
    // Whatever the page cache didn't give a lifetime is not to be kept.
    ...(!response.headers.has('Cache-Control') && { 'Cache-Control': 'no-store' }),
  });
}
