import { expect, type Page, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

const titles = (page: Page) => page.locator('#results .rcard__title a');
const CRANE = '1. Example Crane Home';

async function applyFilters(page: Page, ...labels: string[]) {
  await page.getByRole('button', { name: /^More filters/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Change place and filters' });
  for (const label of labels) await dialog.getByLabel(label).check();
  await dialog.getByRole('button', { name: 'Apply filters' }).click();
  await expect(dialog).toBeHidden();
}

test('filters the list without a reload, and explains an empty one', async ({ page }, testInfo) => {
  await page.goto('/styleguide/search');
  const status = page.locator('[data-search-status]');
  await page.evaluate(() => Object.assign(window, { sameVisit: true }));

  // Best score first, the unscored nursing home last, the one 8 miles away left out.
  await expect(titles(page)).toHaveText([
    CRANE,
    '2. Example Harbor Residence',
    '3. Example Square',
    '4. Example Isle Home',
    '5. Example Bay Nursing Center',
  ]);
  await expect(page.getByText('No sign-up. We never sell your info. No facility will call you.')).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Match' })).toBeDisabled();
  await expect(page.getByRole('tab', { name: 'Fit' })).toBeDisabled();
  await expect(page.getByText('Match and Fit need your answers.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'We cover assisted living in California only, for now' })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('search.png'), fullPage: true });

  const nursing = page.getByRole('button', { name: 'Nursing homes' });
  await nursing.click();
  await expect(titles(page)).toHaveText(['1. Example Bay Nursing Center']);
  await expect(nursing).toBeFocused();
  await expect(status).toHaveText('1 place within 5 miles, sorted by quality.');

  // Its record doesn't say it has memory care.
  await applyFilters(page, 'Memory care (dementia)', 'Takes Medi-Cal');
  await expect(page.getByRole('button', { name: /^More filters/ })).toBeFocused();
  await expect(page.getByRole('heading', { name: 'No nursing homes matching ‘Memory care’ and ‘Takes Medi-Cal’ within 5 miles of Foster City' })).toBeVisible();
  await expect(page.getByText('The ‘Memory care’ filter leaves out 1 place.')).toBeVisible();
  await expect(status).toHaveText(/^No nursing homes matching/);
  await page.screenshot({ path: testInfo.outputPath('no-results.png'), fullPage: true });

  // A card the server didn't render.
  await page.getByRole('button', { name: 'Widen to 15 miles' }).click();
  await expect(titles(page)).toHaveText(['1. Example Oaks Nursing & "Memory" Center']);
  await expect(page.locator('#results')).toContainText('5 of 5 Medicare stars');
  await expect(page.locator('#results .stars-box__s.is-on')).toHaveCount(5);
  await expect(page.locator('#results')).toBeFocused();
  expect(await page.evaluate(() => 'sameVisit' in window)).toBe(true);

  await page.reload();
  await expect(titles(page)).toHaveText(['1. Example Oaks Nursing & "Memory" Center']);
});

test('sorts by Match, Fit and Quality once there is a care plan', async ({ page }) => {
  await page.addInitScript(() => {
    const where = { zip: '94404', max_miles: 15, lat: 37.5585, lng: -122.2711, county: 'San Mateo' };
    sessionStorage.setItem('fcc:v1:plan', JSON.stringify({ help: ['nursing'], where, coverage: ['medi_cal'] }));
  });
  await page.goto('/styleguide/search');
  // Nursing care every day: only the nursing home fits. Match still weighs each record.
  await expect(page.getByRole('tab', { name: 'Match' })).toHaveAttribute('aria-selected', 'true');
  await expect(titles(page).first()).toHaveText('1. Example Bay Nursing Center');

  const quality = page.getByRole('tab', { name: 'Quality' });
  await quality.click();
  await expect(titles(page).first()).toHaveText(CRANE);
  await expect(quality).toBeFocused();
  await quality.press('ArrowLeft');
  await expect(page.getByRole('tab', { name: 'Fit' })).toBeFocused();
  await expect(titles(page).first()).toHaveText('1. Example Bay Nursing Center');
});

test('phones switch between list and map, and Clear keeps focus on the page', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'phone', 'Wide screens show both');
  await page.goto('/styleguide/search');
  await page.getByRole('button', { name: /^Add to compare.*Example Crane Home/ }).click();
  const map = page.getByRole('tab', { name: 'Map' });
  await map.click();
  await expect(page.getByText('The map goes here.')).toBeVisible();
  await expect(page.locator('#results')).toBeHidden();
  // Announcements still reach screen readers: a role lookup skips hidden elements.
  await page.getByRole('button', { name: 'Nursing homes' }).click();
  await expect(page.getByRole('status').filter({ hasText: '1 place within 5 miles' })).toHaveCount(1);
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(map).toBeFocused();
});
