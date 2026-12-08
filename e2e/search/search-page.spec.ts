import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

test('finds care near a place, and helps when there is no place to show', async ({ page, request }, testInfo) => {
  await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: { version: 8, sources: {}, layers: [] } }));

  // The list and the map's place are in the server's own HTML.
  const html = await (await request.get('/search?q=Foster%20City')).text();
  expect(html).toContain('Care near Foster City, California');
  expect(html).toContain('href="/facility/seniors-at-crane-foster-city-ca"');
  expect(html).toMatch(/data-map[^>]+data-lat="37.5585"/);
  expect(html).toContain('<meta name="robots" content="noindex">');

  // A page with homes is kept. One without is not: the place may be published later.
  const cacheControl = async (path: string) => (await request.get(path)).headers()['cache-control'];
  expect(await cacheControl('/search?q=Foster%20City')).toContain('s-maxage=21600');
  expect(await cacheControl('/search?q=zzqqxx')).toBe('no-store');
  expect(await cacheControl('/search?q=Redwood%20City')).toBe('no-store');

  await page.goto('/search?q=Foster%20City');
  await expect(page.getByRole('heading', { level: 1, name: 'Care near Foster City, California' })).toBeVisible();
  // 6 in the city, then 3 nursing homes across the city line, from the county's index.
  await expect(page.locator('#results [data-card]')).toHaveCount(9);
  await expect(page.getByText("We couldn't load every place")).toBeHidden();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('search-page.png'), fullPage: true });

  // No page for this city, so the browser loads the county's index.
  await page.goto('/search?q=Redwood%20City');
  await expect(page.locator('#results')).toContainText('Devonshire Oaks');
  await expect(page.getByText(/Sources: .*Medicare \(CMS\), 1 November 2026/)).toBeVisible();

  // From the home page: the kind of care is kept while asking where.
  await page.goto('/search?type=snf&f=memory,%22%3E');
  await expect(page.getByRole('heading', { level: 1, name: 'Where are you looking?' })).toBeVisible();
  await expect(page.locator('#results')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('search-where.png'), fullPage: true });
  await page.getByRole('textbox', { name: 'City, ZIP code or facility name' }).fill('94404');
  await page.locator('main').getByRole('button', { name: 'Search' }).click();
  await expect(page).toHaveURL(/type=snf.*f=memory(&|$)/);
  await expect(page.getByRole('heading', { level: 1, name: 'Care near Foster City, California 94404' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Nursing homes', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await page.goto('/search?q=devonshire');
  await expect(page.getByRole('link', { name: /^Devonshire Oaks Nursing Center, Redwood City, CA/ })).toHaveAttribute(
    'href',
    '/facility/devonshire-oaks-nursing-center-redwood-city-ca',
  );

  await page.goto('/search?q=zzqqxx');
  await expect(page.getByRole('heading', { level: 1, name: 'We couldn’t find that place' })).toBeVisible();

  await page.goto('/search?q=Reno,%20NV');
  await expect(page.getByRole('heading', { level: 1, name: 'Nursing homes near Reno, Nevada' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'We cover assisted living in California only, for now' })).toBeVisible();
  await expect(page.locator('#results')).toContainText('Advanced Health Care of Reno');

  await page.goto('/search?q=Nevada');
  await expect(page).toHaveURL(/\/places\/nv$/);
});
