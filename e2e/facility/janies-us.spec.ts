import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

test('a 6-bed home keeps its 2 reviews private, and a Nevada home shows only Medicare’s records', async ({ page, request }, testInfo) => {
  await page.goto('/facility/janies-home-foster-city-ca');
  await expect(page.locator('#families')).toContainText('In a small home, a review or price could identify a family.');
  expect(await (await request.get('/facility/janies-home-foster-city-ca')).text()).not.toContain('Test review');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('janies.png'), fullPage: true });

  await page.goto('/facility/advanced-health-care-of-reno-reno-nv');
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex');
  await expect(page.locator('link[rel="canonical"]')).toHaveCount(0);
  await expect(page.locator('#record')).toContainText('We have state records for California only');
  await expect(page.locator('#record .acc__title')).toHaveText([
    'What inspectors found',
    'Federal fines',
    'Complaints',
    'Staffing',
    'Rehab results',
    'Who owns it',
    'What this page can’t tell you',
  ]);
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('us.png'), fullPage: true });
});
