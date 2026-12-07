import { expect, test } from '@playwright/test';

test('urgent help, type the hospital’s list, check the names, rank them and print', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (message) => message.type() === 'error' && errors.push(`${message.text()} ${message.location().url}`));
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    window.print = () => document.documentElement.setAttribute('data-printed', '');
  });
  const main = page.getByRole('main');
  const title = main.getByRole('heading', { level: 1 });

  await page.goto('/');
  await main.getByRole('link', { name: 'Get urgent help' }).click();
  await main.getByRole('link', { name: /^The hospital is discharging them soon/ }).click();
  await expect(title).toHaveText('Leaving the hospital');
  await page.waitForLoadState(); // the form needs its script
  await main.locator('summary',{ hasText: 'Type the names instead' }).click();
  await main.getByRole('textbox', { name: 'Names of the places, one per line' }).fill('Westwood Post Acute\nDevonshire Oaks Nursing Ctr');
  await main.getByRole('button', { name: 'Check these names' }).click();

  await expect(title).toHaveText('We found 2 names. Please check them.');
  await main.getByRole('button', { name: 'Yes, the 2 exact matches are right' }).click();
  await main.getByRole('button', { name: 'Rank these 2 places' }).click();

  await expect(title).toHaveText('Your list, ranked for a rehab stay');
  await expect(main.getByRole('list', { name: 'Ranked places' }).getByRole('heading', { level: 3 })).toHaveText([/Devonshire Oaks/, /Westwood Post-Acute/]);
  await main.getByRole('link', { name: 'Print for the hospital' }).click();
  await expect(title).toHaveText('Our choices for rehab, in order');
  await expect(main.getByRole('list', { name: 'Our choices' }).getByRole('listitem')).toHaveText([/^Devonshire Oaks/, /^Westwood/]);
  await main.getByRole('button', { name: 'Print this page' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-printed', '');
  expect(errors).toEqual([]);
});
