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

  // A town without homes is offered too, and gets the closest ones.
  await page.goto('/search');
  await page.getByRole('textbox', { name: 'City, ZIP code or facility name' }).fill('Atherton');
  await page.locator('main').getByRole('button', { name: 'Search' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Care near Atherton, California' })).toBeVisible();
  await expect(page.getByText('We don’t list any care homes with an Atherton address. These are the closest we have.')).toBeVisible();
  await expect(page.locator('#results')).toContainText('Devonshire Oaks');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('search-town.png'), fullPage: true });
  const suggested = await (await request.get('/api/places/suggest?q=Ather')).json();
  expect(suggested.items).toContainEqual({ kind: 'city', label: 'Atherton, CA', href: '/search?q=Atherton%2C%20CA' });

  // Its assisted living starts 8 miles away, so the list does not start at 5. With nothing to show, the note goes.
  const note = page.getByText('These are the closest we have.');
  await page.goto('/search?q=Atherton&type=rcfe');
  await expect(page.locator('#results [data-card]')).toHaveCount(6);
  await expect(page.getByText('within 15 miles of Atherton')).toBeVisible();
  await expect(note).toBeVisible();
  await expect(page.getByRole('button', { name: 'More filters', exact: true })).toBeVisible(); // not '(1 on)'
  await page.goto('/search?q=Atherton&type=rcfe&f=medicare');
  await expect(page.getByRole('heading', { name: /^No assisted living .* within 30 miles of Atherton$/ })).toBeVisible();
  await expect(note).toBeHidden();

  // When the index fails, the distance waits for a good one.
  await page.route('**/data/index/ca-san-mateo.json', (route) => route.abort(), { times: 1 });
  await page.goto('/search?q=Atherton');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('#results')).toContainText('Devonshire Oaks');
  await expect(page.locator('.shead__count')).toHaveText('1 place within 5 miles of Atherton');

  // From the home page: the kind of care is kept while asking where.
  await page.goto('/search?type=snf&f=memory,%22%3E');
  await expect(page.getByRole('heading', { level: 1, name: 'Where are you looking?' })).toBeVisible();
  await expect(page.locator('#results')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('search-where.png'), fullPage: true });
  await page.getByRole('textbox', { name: 'City, ZIP code or facility name' }).fill('94404');
  await page.locator('main').getByRole('button', { name: 'Search' }).click();
  await expect(page).toHaveURL(/type=snf.*f=memory(&|$)/);
  await expect(page.getByRole('heading', { level: 1, name: 'Care near 94404, California', exact: true })).toBeVisible();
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
