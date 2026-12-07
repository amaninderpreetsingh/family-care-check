import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

const DEVONSHIRE = 'devonshire-oaks-nursing-center-redwood-city-ca';

test('a correction, an error report and a review report each end in a confirmation', async ({ page }, testInfo) => {
  test.slow(); // three real Turnstile checks
  // No page transition, which would blur the screenshots.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(`${name}.png`), fullPage: true });
  const title = (name: string) => page.getByRole('heading', { level: 1, name });
  const problem = page.getByRole('alert').filter({ hasText: 'There’s a problem' });
  const send = page.getByRole('button', { name: 'Send' });
  const confirmed = async () => {
    await expect(title('Thank you')).toBeFocused({ timeout: 20_000 });
    await expect(page.getByRole('heading', { name: 'We got your message' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Go to the facility page' })).toHaveAttribute('href', `/facility/${DEVONSHIRE}`);
  };

  // From the terms page there is no place yet.
  await page.goto('/correction');
  await expect(title('Request a correction')).toBeVisible();
  await send.click();
  await expect(problem).toBeFocused();
  await expect(problem.getByRole('link')).toHaveText([
    'Type the name, then pick the place from the list',
    'Choose what is wrong',
    'Tell us what is wrong',
  ]);
  await expectNoHorizontalScroll(page);
  await shot('problems');
  await page.getByLabel('Name of the nursing home or assisted living').pressSequentially('devonsh');
  await page.getByRole('radio', { name: /^Devonshire Oaks Nursing Center/ }).check();
  await page.getByRole('radio', { name: 'Name, address or phone number' }).check();
  await page.getByLabel('What is wrong, and what should it say?').fill('Test. The phone number is old.');
  await page.getByLabel('Your email address (optional)').fill('not an address');
  await send.click();
  await expect(problem.getByRole('link')).toHaveText(['Enter an email address like name@example.com, or leave it empty']);
  await page.getByLabel('Your email address (optional)').fill('');
  await send.click();
  await confirmed();
  await shot('correction-sent');

  await page.goto(`/correction?f=${DEVONSHIRE}&item=test-item`);
  await expect(title('Report an error')).toBeVisible();
  await expect(page.getByText('Devonshire Oaks Nursing Center')).toBeVisible();
  await page.getByRole('radio', { name: 'It doesn’t match the original record' }).check();
  await shot('item');
  await send.click();
  await confirmed();

  // A failed send keeps the answers, and trying again works.
  await page.goto(`/correction?f=${DEVONSHIRE}&review=900001`);
  await expect(title('Report this review')).toBeVisible();
  await expect(page.getByText('We never remove one for being negative.')).toBeVisible();
  await page.getByRole('radio', { name: 'It names a resident or a worker' }).check();
  await page.route('**/api/reports', (route) => route.fulfill({ status: 429, json: { error: 'rate_limited' } }), { times: 1 });
  await send.click();
  await expect(page.getByRole('alert').filter({ hasText: 'We couldn’t send this' })).toContainText('Try again tomorrow.', { timeout: 20_000 });
  await expectNoHorizontalScroll(page);
  await shot('review-failed');
  await send.click();
  await confirmed();
});
