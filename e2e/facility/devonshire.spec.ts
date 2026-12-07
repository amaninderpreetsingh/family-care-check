import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

test('Devonshire Oaks: the whole record in order, with the 2023 harm finding Medicare dropped', async ({ page, request }, testInfo) => {
  await page.goto('/facility/devonshire-oaks-nursing-center-redwood-city-ca');
  const main = page.locator('main');
  await expect(main.getByRole('heading', { level: 1, name: 'Devonshire Oaks Nursing Center' })).toBeVisible();
  await expect(main.getByRole('heading', { level: 2 })).toHaveText([
    '3 things to know before you visit',
    'Report card',
    'What it costs',
    'The full record',
    'What families say',
    'Nearby alternatives',
    'If you have a concern here',
    'Common questions about Devonshire Oaks Nursing Center',
    'Sources and dates',
  ]);
  await expect(page.locator('#report-card .miss').first()).toContainText(/dropped from Medicare’s current data/i);
  await expect(page.locator('#sources')).toContainText('Inspections since 1 August 2023.');

  // From the first thing to know, straight to the finding.
  await page.locator('#questions').getByRole('link', { name: 'See the inspections' }).click();
  const inspections = page.getByRole('region', { name: /What inspectors found/ });
  await expect(inspections).toContainText('1 August 2023, complaint federal inspection: 1 finding, highest level G');
  await expect(inspections).toContainText('Level G, a resident was harmed');
  await expect(inspections.getByText('Dropped from Medicare’s current data. We keep the history.').first()).toBeVisible();

  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('devonshire.png'), fullPage: true });

  expect((await request.get('/facility/no-such-home')).status()).toBe(404);
});
