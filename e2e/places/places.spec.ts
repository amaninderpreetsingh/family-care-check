import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

test('lists California by county and city, a city’s care, and Nevada nursing homes', async ({ page, request }, testInfo) => {
  await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: { version: 8, sources: {}, layers: [] } }));

  await page.goto('/places/ca');
  await expect(page.getByRole('heading', { name: 'San Mateo County' })).toBeVisible();
  await expect(page.getByRole('main')).not.toContainText(/out.of.state/i);
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('places-ca.png'), fullPage: true });
  await page.locator('main').getByRole('link', { name: 'Foster City' }).click();

  await expect(page).toHaveURL(/\/places\/ca\/foster-city$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Care near Foster City, California' })).toBeVisible();
  await expect(page.locator('#results [data-card]')).toHaveCount(9);
  await page.getByRole('button', { name: 'Are there nursing homes in Foster City?' }).click();
  await expect(page.getByText('The closest are in San Mateo, Belmont, Burlingame and Redwood City.')).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('places-city.png'), fullPage: true });

  // What a search engine gets.
  const city = await request.get('/places/ca/foster-city');
  const html = await city.text();
  expect(html).toContain('href="/facility/janies-home-foster-city-ca"');
  expect(html).toMatch(/data-map[^>]+data-lat="37.5585"/);
  expect(html).toMatch(/<link rel="canonical" href="https?:\/\/[^/"]+\/places\/ca\/foster-city">/);
  expect(html).toContain('"@type":"BreadcrumbList"');
  expect(html).not.toContain('noindex');
  expect(city.headers()['x-robots-tag']).toBeUndefined();

  await page.goto('/places/nv');
  await expect(page.getByRole('heading', { level: 1, name: 'Nursing homes in Nevada' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'We cover assisted living in California only, for now' })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('places-nv.png'), fullPage: true });
  await page.locator('main').getByRole('link', { name: 'Reno' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Nursing homes near Reno, Nevada' })).toBeVisible();
  await expect(page.locator('#results')).toContainText('Advanced Health Care of Reno');

  // A state with no homes yet: not kept for 6 hours.
  expect((await request.get('/places/wy')).headers()['cache-control']).toContain('no-store');

  expect((await request.get('/places/zz')).status()).toBe(404);
  expect((await request.get('/places/ca/no-such-city')).status()).toBe(404);
});
