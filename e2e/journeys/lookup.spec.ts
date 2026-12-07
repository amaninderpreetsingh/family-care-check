import { expect, test } from '@playwright/test';

test('look up a place, compare it with another, and print', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (message) => message.type() === 'error' && errors.push(`${message.text()} ${message.location().url}`));
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    window.print = () => document.documentElement.setAttribute('data-printed', '');
  });
  await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ json: { version: 8, sources: {}, layers: [] } }));
  const main = page.getByRole('main');
  const title = main.getByRole('heading', { level: 1 });
  const tray = page.getByRole('region', { name: 'Places to compare' });

  await page.goto('/');
  await main.getByRole('combobox', { name: 'City, ZIP code or facility name' }).fill('Foster City');
  await main.getByRole('button', { name: 'Search' }).click();
  await expect(title).toHaveText('Care near Foster City, California');

  await page.locator('#results').getByRole('link', { name: /Atria at Foster Square/ }).first().click();
  await expect(title).toHaveText(/Atria at Foster Square/);
  await page.waitForLoadState(); // the compare buttons need their script
  await main.getByRole('button', { name: 'Add to compare' }).first().click();
  await expect(tray).toContainText('1 of 4 picked');

  await page.goBack();
  await expect(title).toHaveText('Care near Foster City, California');
  await page.getByRole('button', { name: /^Add to compare.*Janie’s Home/ }).click();
  await expect(tray).toContainText('2 of 4 picked');
  await tray.getByRole('link', { name: 'Compare' }).click();

  await expect(title).toHaveText('Comparing 2 places');
  const table = page.getByRole('table', { name: /side by side$/ });
  await expect(table.getByRole('link', { name: /Atria at Foster Square/ }).first()).toBeVisible();
  await expect(table.getByRole('link', { name: 'Janie’s Home' }).first()).toBeVisible();
  await page.waitForLoadState(); // so does the print button
  await main.getByRole('button', { name: 'Print this comparison' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-printed', '');
  expect(errors).toEqual([]);
});
