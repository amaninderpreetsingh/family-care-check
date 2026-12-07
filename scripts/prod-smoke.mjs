// Read-only check of the live site at soft launch. Runbook: docs/runbooks/soft-launch.md
//   node scripts/prod-smoke.mjs
import { pathToFileURL } from 'node:url';

export const SITE = 'https://familycarecheck.com';

// The golden pipeline test builds the same two pages.
const RCFE = '/facility/atria-at-foster-square-foster-city-ca';
const SNF = '/facility/devonshire-oaks-nursing-center-redwood-city-ca';

/** The only way these scripts reach the site: GET or HEAD, this host, redirects not followed. */
export async function get(path, { method = 'GET', headers = {} } = {}) {
  if (method !== 'GET' && method !== 'HEAD') throw new Error(`Refused ${method}: this script only reads`);
  const url = new URL(path, SITE);
  if (url.origin !== SITE) throw new Error(`Refused ${url.origin}: this script only reads ${SITE}`);
  const response = await fetch(url, {
    method,
    headers: { 'User-Agent': 'FamilyCareCheck-Smoke/1.0', ...headers },
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, headers: response.headers, body: await response.text() };
}

export const locs = (xml) => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, loc]) => loc);

const facilityPage = ({ body }) => [
  !body.includes('Data as of') && 'no "Data as of"',
  /<meta[^>]+noindex/.test(body) && 'is noindex',
];

/** Each check lists what is wrong. */
const CHECKS = {
  '/': ({ body }) => [!/<h1[\s>]/.test(body) && 'no heading'],
  [RCFE]: facilityPage,
  [SNF]: facilityPage,
  '/robots.txt': ({ body }) => {
    const lines = body.split('\n').map((line) => line.trim());
    return [
      lines.includes('Disallow: /') && 'blocks the whole site (INDEXING=off)',
      !lines.includes(`Sitemap: ${SITE}/sitemap-index.xml`) && 'no sitemap line',
    ];
  },
  // robots.txt is the same for "facilities" and "all". Only this tells them apart.
  '/sitemap-index.xml': ({ body }) => {
    const names = locs(body).map((loc) => loc.replace(`${SITE}/sitemaps/`, ''));
    return [
      ...['rcfe-1.xml', 'snf-ca-1.xml'].map((name) => !names.includes(name) && `no ${name}`),
      names.includes('static.xml') && 'lists static.xml, so INDEXING is not "facilities"',
    ];
  },
};

export async function smoke() {
  let ok = true;
  for (const [path, check] of Object.entries(CHECKS)) {
    let problems;
    try {
      const response = await get(path);
      problems = response.status === 200 ? check(response).filter(Boolean) : [`status ${response.status}`];
    } catch (error) {
      problems = [error.cause?.code ?? error.message];
    }
    if (problems.length > 0) ok = false;
    console.log(`${problems.length > 0 ? 'FAIL' : 'ok  '} ${path}${problems.map((p) => `\n       ${p}`).join('')}`);
  }
  return ok;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href && !(await smoke())) process.exitCode = 1;
