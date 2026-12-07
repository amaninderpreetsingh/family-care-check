import { expect, test } from '@playwright/test';

test('something’s wrong: being asked to leave, then the home’s record', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (message) => message.type() === 'error' && errors.push(`${message.text()} ${message.location().url}`));
  page.on('pageerror', (error) => errors.push(String(error)));
  // Suggestions close when the page scrolls, so no smooth scrolling.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const main = page.getByRole('main');
  const title = main.getByRole('heading', { level: 1 });

  await page.goto('/');
  await main.getByRole('link', { name: 'Something’s wrong at a facility?' }).click();
  await main.getByRole('link', { name: /^They’re being asked to leave/ }).click();
  await expect(title).toHaveText('Being asked to leave a nursing home or assisted living');
  await expect(main.getByRole('region', { name: 'Who to call' }).getByRole('link', { name: '1-800-231-4024' })).toBeVisible();

  await main.getByRole('combobox', { name: 'City, ZIP code or facility name' }).pressSequentially('Devonshire');
  // On touch screens the list is there, but see-through, for the first half second.
  await expect(page.locator('.place-combo__pop')).toHaveCSS('opacity', '1');
  await page.getByRole('option', { name: /Devonshire Oaks/ }).click();
  await expect(page).toHaveURL('/facility/devonshire-oaks-nursing-center-redwood-city-ca');
  await expect(title).toHaveText(/Devonshire Oaks Nursing Center/);
  expect(errors).toEqual([]);
});
