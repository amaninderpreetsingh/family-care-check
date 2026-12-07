import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

test('explains the draft score and its fairness rules', async ({ page }, testInfo) => {
  await page.goto('/how-we-score');
  await expect(page.getByRole('heading', { level: 1, name: 'How we score' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'This score is a draft' })).toBeVisible();
  const main = page.getByRole('main');
  await expect(main).toContainText('Nursing homes don’t have our score yet');
  await expect(main).toContainText('doesn’t adjust for size yet');

  const contents = page.getByRole('navigation', { name: 'On this page' });
  if (testInfo.project.name === 'phone') {
    await expect(contents.getByText('The three numbers')).toBeHidden();
    await contents.getByText('On this page').click();
  }
  await expect(contents.getByRole('link')).toHaveCount(5);

  await main.getByText('Show the points taken off').click();
  await expect(main.getByText('2 points for each serious (Type A) citation')).toBeVisible();
  await expect(main.getByText('1 point for each Type B citation')).toBeVisible();
  await expect(main.getByText('3 points for each upheld complaint')).toBeVisible();
  await expect(main.getByText('5 points for each fine')).toBeVisible();

  // The ETL decides who gets a score, so the page has to give the same number.
  const min = /FCC_SCORE_MIN_VISITS", "(\d+)"/.exec(readFileSync('etl/fcc_etl/score.py', 'utf8'))?.[1];
  await main.getByText('Show 2 more').click();
  await expect(main.getByText(`fewer than ${min} state visits`)).toBeVisible();
  // The home page links here.
  await expect(page.locator('#never')).toHaveText('What we never do');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('how-we-score.png'), fullPage: true });
});

test('shows the live date of every source', async ({ page }, testInfo) => {
  await page.goto('/data-we-use');
  await expect(page.getByRole('heading', { level: 1, name: 'What we can and can’t tell you' })).toBeVisible();
  // These dates are in fixtures/pages/freshness.json, not in the page.
  await expect(page.getByText('Last checked 3 December 2026.')).toBeVisible();
  const dates = page.getByRole('region', { name: 'How recent our data is' });
  await expect(dates.locator('dt')).toHaveCount(6);
  const row = (name: string) => dates.locator('dl > div').filter({ has: page.getByRole('link', { name }) });
  await expect(row('Medicare (CMS)')).toContainText('Data from 1 November 2026.');
  await expect(row('State money report (HCAI)')).toContainText('Data from 17 February 2026.');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('data-we-use.png'), fullPage: true });
});

test('says how we stay independent, and tells website owners about our bots', async ({ page }, testInfo) => {
  await page.goto('/about');
  await expect(page.getByRole('heading', { level: 1, name: 'About us' })).toBeVisible();
  await expect(page.getByRole('main')).toContainText('We take no money from facilities');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('about.png'), fullPage: true });

  await expect(page.getByRole('main').getByRole('link', { name: 'Our bots' })).toHaveAttribute('href', '/about/data');
  await page.goto('/about/data');
  const main = page.getByRole('main');
  const agent = /USER_AGENT = "(.+)"/.exec(readFileSync('etl/fcc_etl/config.py', 'utf8'))?.[1];
  await expect(main.getByText(agent!, { exact: true })).toBeVisible();
  await expect(main.getByText('FamilyCareCheck-User', { exact: true })).toBeVisible();
  await expect(main.getByRole('link', { name: 'data@familycarecheck.com' })).toHaveAttribute('href', 'mailto:data@familycarecheck.com');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('about-data.png'), fullPage: true });
});
