import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

test('lists the statewide lines, then the numbers for the chosen county', async ({ page }, testInfo) => {
  await page.goto('/help-lines');
  await expect(page.getByRole('heading', { level: 1, name: 'Free help lines' })).toBeVisible();
  const main = page.getByRole('main');
  await expect(main.getByRole('link', { name: 'Call 911' })).toHaveAttribute('href', 'tel:911');
  await expect(main.getByRole('link', { name: '1-800-434-0222' })).toHaveAttribute('href', 'tel:+18004340222');
  await expect(main.getByRole('link', { name: '1-800-231-4024' })).toHaveAttribute('href', 'tel:+18002314024');
  await main.getByText('Show 3 more lines').click();
  await expect(main.getByRole('link', { name: '1-844-538-8766' })).toHaveAttribute('href', 'tel:+18445388766');

  // No county chosen yet
  const picker = main.getByRole('combobox', { name: 'County' });
  const county = main.getByRole('region', { name: / County$/ });
  await expect(picker.locator('option:not([value=""])')).toHaveCount(58);
  await expect(county).toHaveCount(0);

  await picker.selectOption('San Mateo');
  await expect(county).toHaveCount(1);
  await expect(county.getByRole('heading', { name: 'San Mateo County' })).toBeVisible();
  await expect(county.getByRole('link', { name: '650-627-9350' })).toHaveAttribute('href', 'tel:+16506279350');
  await expect(county.getByRole('link', { name: '650-780-5707' })).toHaveAttribute('href', 'tel:+16507805707');
  await expect(county.getByRole('link', { name: '844-868-0938' })).toHaveAttribute('href', 'tel:+18448680938');
  await expect(county.getByRole('link', { name: /California Department of Aging/ })).toHaveAttribute('href', /^https:\/\/aging\.ca\.gov\/.*cc=sm$/);
  await expect(county).toContainText('Checked 7 December 2026');
  await expect(main.getByRole('status')).toHaveText('Showing San Mateo County.');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('help-lines.png'), fullPage: true });

  await picker.selectOption('Los Angeles');
  await expect(county).toHaveCount(1);
  await expect(county.getByRole('link', { name: '213-482-7252' })).toBeVisible();
});

test('without scripts, every county is listed', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto('/help-lines');
  await expect(page.getByRole('main').getByRole('region', { name: / County$/ })).toHaveCount(58);
  await expect(page.getByLabel('County', { exact: true })).toBeHidden();
  await context.close();
});
