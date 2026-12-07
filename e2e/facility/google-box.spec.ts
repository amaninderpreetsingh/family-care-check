import { expect, type Page, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

const PLACE_ID = 'ChIJ-example-place-id';
const GOOGLE = /^https:\/\/([\w-]+\.)*(google|googleapis|gstatic)\.com\//;

// Stands in for Maps JS. The real <gmp-place-review-summary> draws this heading, disclosure
// and these links itself, so the page's job is to ask for it and never hide any of it.
const FAKE_MAPS = `
  const part = (html) => class extends HTMLElement { connectedCallback() { this.innerHTML = html; } };
  customElements.define('gmp-place-rating', part('4.1 (87)'));
  customElements.define('gmp-place-review-summary', part(
    '<p>Review summary</p><p>Families mention kind staff.</p><p>Summarized with Gemini</p>' +
    '<a href="#r">See reviews</a> <a href="#a">About this summary</a> <a href="#f">Report summary</a>'));
  customElements.define('gmp-place-attribution', part('Google Maps'));
  customElements.define('gmp-place-details', class extends HTMLElement {
    connectedCallback() { setTimeout(() => this.dispatchEvent(new Event('gmp-load'))); }
  });
  window.google = { maps: { importLibrary: async () => ({}) } };
  window[new URL(document.currentScript.src).searchParams.get('callback')]();
`;

/** Answers every Google request here, so none leaves the machine, and lists them. */
async function fakeGoogle(page: Page) {
  const google = { requests: [] as string[], down: false, held: undefined as Promise<void> | undefined };
  await page.route(GOOGLE, async (route) => {
    google.requests.push(route.request().url());
    await google.held;
    return google.down ? route.abort() : route.fulfill({ contentType: 'text/javascript', body: FAKE_MAPS });
  });
  return google;
}

test('asks Google only after the click, then shows its summary whole', async ({ page }, testInfo) => {
  const google = await fakeGoogle(page);
  await page.goto('/styleguide/google-box', { waitUntil: 'networkidle' });
  const box = page.getByTestId('with-id');
  const show = box.getByRole('button', { name: 'Show Google rating and review summary' });
  await expect(show).toBeVisible();
  expect(google.requests).toEqual([]);

  // Google down: say so, and let them try again.
  google.down = true;
  await show.click();
  await expect(box.getByRole('status')).toHaveText('Google’s reviews didn’t load. Try again, or see them on Google Maps.');
  await expect(show).toBeFocused();

  // No answer: say so after 10 seconds. The next try uses the same download.
  await page.clock.install();
  google.down = false;
  google.requests.length = 0;
  let answer = () => {};
  google.held = new Promise((resolve) => (answer = resolve));
  await show.click();
  await expect(box.getByRole('status')).toHaveText('Loading from Google.');
  await page.clock.runFor(10_000);
  await expect(box.getByRole('status')).toContainText('Google’s reviews didn’t load.');
  await page.clock.resume();

  await show.click();
  answer();
  const details = box.locator('gmp-place-details');
  await expect(details.locator('gmp-place-details-place-request')).toHaveAttribute('place', PLACE_ID);
  for (const text of ['Review summary', 'Summarized with Gemini', 'Google Maps'])
    await expect(details.getByText(text, { exact: true })).toBeVisible();
  for (const name of ['See reviews', 'About this summary', 'Report summary'])
    await expect(details.getByRole('link', { name })).toBeVisible();
  await expect(show).toBeHidden();
  await expect(box.locator('[data-google-status]')).toBeEmpty();

  expect(google.requests).toHaveLength(1);
  const script = new URL(google.requests[0] ?? '');
  expect(script.origin + script.pathname).toBe('https://maps.googleapis.com/maps/api/js');
  expect(script.searchParams.get('key')).toBe('styleguide-key');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('google-box.png'), fullPage: true });
});

test('a home with no place ID gets only the Yelp link', async ({ page }) => {
  await page.goto('/styleguide/google-box');
  const box = page.getByTestId('without-id');
  await expect(box).toHaveText('Read reviews on Yelp');
  await expect(box.getByRole('link')).toHaveAttribute(
    'href',
    'https://www.yelp.com/search?find_desc=Example+Harbor+Residence&find_loc=Foster+City%2C+CA',
  );
});
