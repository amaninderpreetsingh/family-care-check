// Every route in §3.4 of the build spec, with seeded slugs. Add new pages here.
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';

const ATRIA = 'atria-at-foster-square-foster-city-ca';
const WESTWOOD = 'westwood-post-acute-san-jose-ca';
const DEVONSHIRE = 'devonshire-oaks-nursing-center-redwood-city-ca';

/** What the family typed on earlier pages, by sessionStorage key. Without it these pages send people back. */
type Saved = Record<string, unknown>;

const plan: Saved = {
  'fcc:v1:plan': {
    who: 'parent',
    where: { zip: '94404', max_miles: 15, lat: 37.5585, lng: -122.2711, county: 'San Mateo' },
    help: ['bathing', 'memory'],
    when: 'weeks',
    savings: '50k_250k',
    income: '2k_4k',
    home: 'yes',
    veteran: 'yes',
    coverage: ['medicare'],
  },
};
const discharge: Saved = {
  'fcc:v1:discharge': {
    names: [
      { raw_name: 'Westwood Post Acute', slug: WESTWOOD },
      { raw_name: 'Devonshire Oaks', slug: DEVONSHIRE },
    ],
    stay: 'rehab',
  },
};
const share: Saved = {
  'fcc:v1:share': {
    facility: { slug: WESTWOOD, name: 'Westwood Post-Acute', city: 'San Jose', kind: 'snf', capacity: null },
    relationship: 'family',
    insider: false,
    from_year: 2024,
    to_year: 'now',
    ratings: { care: 2 },
    choose_again: 'no',
    price: { stay: 'long_term', rate: { amount: 410, per: 'day' } },
    review_text: 'Test. Call lights took an hour.',
    show_as: 'anonymous',
    publish: 'when_checked',
  },
  // One pixel.
  'fcc:v1:share-bill': {
    jpeg: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
    read: ['rate'],
  },
};
const sent: Saved = { 'fcc:v1:share-sent': { submission_id: 'sweep', slug: WESTWOOD, name: 'Westwood Post-Acute' } };

export interface Route {
  path: string;
  /** Default 200. */
  status?: number;
  saved?: Saved;
}

const at = (paths: string[], more: Omit<Route, 'path'> = {}): Route[] => paths.map((path) => ({ path, ...more }));

export const PUBLIC: Route[] = [
  ...at(['/', '/search', '/search?q=94404', '/search?q=Reno%2C%20NV', '/search?q=Atria', '/search?q=qqqq']),
  ...at(['/places/ca', '/places/ca/foster-city', '/places/nv']),
  ...at([
    `/facility/${DEVONSHIRE}`,
    `/facility/${WESTWOOD}`,
    `/facility/${ATRIA}`,
    `/facility/${ATRIA}-license-415600980`,
    '/facility/janies-home-foster-city-ca',
    '/facility/advanced-health-care-of-reno-reno-nv',
  ]),
  ...at(['/compare', `/compare?f=${DEVONSHIRE},${WESTWOOD},${ATRIA}`]),
  ...at(['/plan', ...['who', 'where', 'help', 'when', 'savings', 'income', 'home', 'veteran', 'coverage'].map((step) => `/plan/${step}`)]),
  ...at(['/plan/result', '/plan/print', '/plan/save'], { saved: plan }),
  ...at(['/plan/saved/none', '/facility-reply/none', '/share/verified']), // links that have expired
  ...at(['/urgent', '/discharge', '/discharge/going-home']),
  ...at(['/discharge/check', '/discharge/result', '/discharge/print'], { saved: discharge }),
  ...at(['/something-wrong', ...['being-asked-to-leave', 'care-problems', 'abuse-or-neglect', 'billing'].map((p) => `/something-wrong/${p}`)]),
  ...at([
    '/guides',
    ...[
      'assisted-living-vs-nursing-home', 'does-medicare-pay-for-assisted-living', 'facility-billing-disputes', 'hospice-in-assisted-living',
      'hospital-discharge-rights', 'how-to-file-a-complaint', 'how-to-tour', 'medi-cal-long-term-care', 'medicare-rehab-3-day-rule',
      'medicare-vs-medi-cal', 'memory-care-questions', 'paying-for-assisted-living', 'preventing-falls', 'reading-nursing-home-inspections',
      'resident-rights-california', 'respite-care', 'sharing-care-with-siblings', 'sundowning', 'type-a-and-type-b-citations',
      'va-aid-and-attendance', 'what-the-ombudsman-does',
    ].map((slug) => `/guides/${slug}`),
  ]),
  ...at(['/help-lines', '/how-we-score', '/about', '/about/data', '/data-we-use', '/review-guidelines', '/privacy', '/terms']),
  ...at(['/share', '/share/facility']),
  ...at(['about', 'ratings', 'price', 'price-check', 'review', 'privacy', 'email'].map((step) => `/share/${step}`), { saved: share }),
  ...at(['/share/check-email'], { saved: sent }),
  ...at([`/correction?f=${ATRIA}`, '/corrections']),
  ...at(['/500']),
  ...at(['/no-such-page', '/facility/no-such-home'], { status: 404 }),
];

export const ADMIN: Route[] = at(['/admin', ...['spot-check', 'reports', 'corrections', 'uploads', 'facility-contacts'].map((p) => `/admin/${p}`)]);

/** Real homes in the fixtures' lists that have no fixture page of their own. Every other link must work. */
export const NO_FIXTURE = [
  'always-tlc-foster-city-ca', 'belmont-healthcare-center-belmont-ca', 'brookside-skilled-nursing-hospital-san-mateo-ca',
  'emerald-retirement-residence-foster-city-ca', 'peninsula-post-acute-burlingame-ca', 'san-mateo-medical-center-d-p-snf-san-mateo-ca',
  'seniors-at-crane-foster-city-ca', 'sonas-home-foster-city-ca',
].map((slug) => `/facility/${slug}`);

/** Not pages. */
export const FILES = ['/robots.txt', '/sitemap-index.xml', '/sitemaps/static.xml', '/sitemaps/guides.xml', '/sitemaps/rcfe-1.xml', '/api/health', '/healthz'];

/** A test Access token, signed with the key the e2e server made when it started. */
export function accessHeader(): Record<string, string> {
  const key = JSON.parse(readFileSync('.wrangler/e2e/access-key.json', 'utf8'));
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = { iss: 'https://local.cloudflareaccess.invalid', aud: ['local-access-aud'], exp: Math.floor(Date.now() / 1000) + 900 };
  const body = `${part({ alg: 'RS256', kid: 'e2e' })}.${part(claims)}`;
  const signature = sign('sha256', Buffer.from(body), createPrivateKey({ key, format: 'jwk' }));
  return { 'Cf-Access-Jwt-Assertion': `${body}.${signature.toString('base64url')}` };
}

/** Opens a page as someone who came through the pages before it. Returns its status. */
export async function open(page: Page, { path, saved }: Route): Promise<number | undefined> {
  // Only our own server: no calls to Google, the map tiles or Turnstile.
  await page.route(
    (url) => url.hostname !== '127.0.0.1' && url.protocol.startsWith('http'),
    // An empty map style: without one the page never goes quiet.
    (route) => (route.request().url().includes('/styles/') ? route.fulfill({ json: { version: 8, sources: {}, layers: [] } }) : route.abort()),
  );
  if (saved) {
    await page.addInitScript((entries) => {
      for (const [key, value] of entries) sessionStorage.setItem(key, JSON.stringify(value));
    }, Object.entries(saved));
  }
  const response = await page.goto(path);
  await page.waitForLoadState('networkidle');
  // Without the answers they need, some pages go back to an earlier step.
  expect(new URL(page.url()).pathname, 'still on the page').toBe(new URL(path, page.url()).pathname);
  return response?.status();
}

/** Opens every accordion and "Show details", so what is inside gets checked too. */
export async function unfold(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const details of document.querySelectorAll('details')) details.open = true;
    for (const button of document.querySelectorAll<HTMLElement>('.acc__btn[aria-expanded="false"]')) button.click();
  });
}
