import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

test('home shows the finder first, the four doors and an example report, and searches a city', async ({ page }, testInfo) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Find care you can afford, and places you can trust');

  const main = page.getByRole('main');
  const finder = main.getByRole('search', { name: 'Find care' });
  // The plain field becomes a combobox once its script has loaded.
  const field = finder.getByRole('combobox', { name: 'City, ZIP code or facility name' });
  await expect(field).toBeInViewport({ ratio: 1 });
  await expect(finder.getByRole('button')).toHaveText(['Search']);
  await expect(finder.getByRole('button', { name: 'Search' })).toBeInViewport({ ratio: 1 });
  await expect(main.getByText('No sign-up. We never sell your info. No facility will call you.')).toBeVisible();

  const urgent = main.getByRole('region', { name: 'Need care in the next few days?' });
  await expect(urgent.getByRole('link', { name: 'Get urgent help' })).toHaveAttribute('href', '/urgent');
  await expect(urgent.getByRole('link', { name: 'Something’s wrong at a facility?' })).toHaveAttribute('href', '/something-wrong');
  await expect(main.getByRole('link', { name: 'Start my care plan' })).toHaveAttribute('href', '/plan');

  const example = main.getByRole('article', { name: 'Devonshire Oaks Nursing Center' });
  await expect(example.getByText('Example', { exact: true })).toBeVisible();
  await expect(example).toContainText('Resident harmed, found by a complaint inspection in August 2023.');
  await expect(main.getByRole('link', { name: 'See the full example report' })).toHaveAttribute(
    'href',
    '/facility/devonshire-oaks-nursing-center-redwood-city-ca',
  );
  await expect(main.getByText(/^Placeholder photo/)).toHaveCount(2);
  await expectNoHorizontalScroll(page);

  // Opens the answer, not just the list of questions.
  await main.getByRole('link', { name: 'Paying with Medi-Cal' }).click();
  await expect(main.getByRole('button', { name: 'How does Medi-Cal pay for a nursing home?' })).toHaveAttribute('aria-expanded', 'true');

  // Every photo loads (the lazy ones once they are on screen).
  for (const img of await main.locator('img').all()) {
    await img.scrollIntoViewIfNeeded();
    await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  }
  await page.screenshot({ path: testInfo.outputPath('home.png'), fullPage: true });

  await field.fill('Foster City');
  await finder.getByRole('button', { name: 'Search' }).click();
  await expect(page).toHaveURL(/\/search\?q=Foster\+City$/);
});
