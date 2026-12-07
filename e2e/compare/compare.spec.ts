import { expect, type Page, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

const ATRIA = 'atria-at-foster-square-foster-city-ca';
const ATRIA_OLD = 'atria-at-foster-square-foster-city-ca-license-415600980';
const JANIES = 'janies-home-foster-city-ca';
const DEVONSHIRE = 'devonshire-oaks-nursing-center-redwood-city-ca';
const WESTWOOD = 'westwood-post-acute-san-jose-ca';

const main = (page: Page) => page.getByRole('table', { name: /side by side$/ });
const cells = (page: Page, label: string) =>
  page.getByRole('row').filter({ has: page.getByRole('rowheader', { name: label, exact: true }) }).getByRole('cell');

test('compares places side by side, scrolls inside its box, prints in full and removes a place', async ({ page }, testInfo) => {
  await page.goto('/compare');
  await expect(page.getByRole('heading', { level: 1, name: 'No places to compare yet' })).toBeVisible();
  // Picked on the search page, so Remove has to take it off that list too.
  await page.evaluate((picks) => localStorage.setItem('fcc-compare', JSON.stringify(picks)), [ATRIA, JANIES, DEVONSHIRE]);

  await page.goto(`/compare?f=${ATRIA},${JANIES},${DEVONSHIRE}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Comparing 3 places' })).toBeVisible();
  await expect(main(page).getByRole('columnheader')).toHaveCount(4);
  await expect(cells(page, 'Draft quality score')).toHaveText([/^\s*59 out of 100/, /^\s*26 out of 100/, 'No score yet']);
  await expect(cells(page, 'Medicare stars')).toHaveText([/Not rated/, /Not rated/, /5 of 5/]);
  // The new license is clean. The record of the old one must still show.
  await expect(cells(page, 'Complaints')).toHaveText([
    /Previous license: 37 allegations, 8 upheld/,
    /3 allegations, 3 upheld/,
    /Not available here yet/,
  ]);
  await expect(cells(page, 'Serious findings')).toHaveText([
    /Serious problem.*Previous license: 3 serious \(Type A\), 11 Type B/,
    /Serious problem.*24 serious \(Type A\), 7 Type B/,
    /Serious problem.*1 harm finding \(2023\)/,
  ]);
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('compare.png'), fullPage: true });

  if (testInfo.project.name === 'phone') {
    const box = page.getByRole('region', { name: /side by side/ });
    const label = main(page).getByRole('rowheader', { name: 'Size' });
    const before = await label.boundingBox();
    await box.evaluate((el) => (el.scrollLeft = 200));
    expect(await box.evaluate((el) => el.scrollLeft)).toBe(200);
    expect((await label.boundingBox())?.x).toBe(before?.x);
  }

  const price = page.locator('th', { hasText: /^Price$/ });
  await expect(price).toBeHidden();
  await page.emulateMedia({ media: 'print' });
  // Letter paper, less the margins.
  const screen = page.viewportSize()!;
  await page.setViewportSize({ width: 720, height: 960 });
  await expect(price).toBeVisible();
  await expect(cells(page, 'Price').last()).toContainText('$700 a day');
  for (const chrome of ['.site-header', '.site-footer', '.talk', '.back-link', '[data-print]', '.more > summary']) {
    await expect(page.locator(chrome).first()).toBeHidden();
  }
  await expect(page.getByRole('button', { name: /^Remove/ })).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('print.png'), fullPage: true });
  await page.emulateMedia({ media: 'screen' });
  await page.setViewportSize(screen);

  await page.getByRole('button', { name: 'Remove Janie’s Home' }).press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Comparing 2 places' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Janie’s Home' })).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('fcc-compare'))).toBe(JSON.stringify([ATRIA, DEVONSHIRE]));
});

test('shows the first 4 of 5 places with a note, and says when one is missing', async ({ page }, testInfo) => {
  await page.goto(`/compare?f=${[ATRIA, ATRIA_OLD, JANIES, DEVONSHIRE, WESTWOOD].join(',')}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Comparing 4 places' })).toBeVisible();
  await expect(page.getByText('You can compare up to 4 places, so we’re showing the first 4.')).toBeVisible();
  await expect(main(page).getByRole('columnheader')).toHaveCount(5);
  await expect(page.getByRole('link', { name: 'Westwood Post-Acute' })).toHaveCount(0);
  await expect(main(page).getByText('License closed', { exact: true })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('four.png'), fullPage: true });

  await page.goto(`/compare?f=${WESTWOOD},no-such-home`);
  await expect(page.getByRole('heading', { level: 1, name: 'Comparing 1 place' })).toBeVisible();
  await expect(page.getByText('We couldn’t find 1 of the places in this link.')).toBeVisible();
  await expect(cells(page, 'Draft quality score')).toHaveText('No score yet');
});
