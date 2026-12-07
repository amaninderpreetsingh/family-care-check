import { expect, type Page, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

// As the planner saves them for a parent in Foster City.
const ANSWERS = {
  who: 'parent',
  where: { zip: '94404', max_miles: 5, lat: 37.5585, lng: -122.2711, county: 'San Mateo' },
  help: ['bathing', 'memory'],
  when: 'months',
  savings: '50k_250k',
  income: 'no_answer',
  home: 'yes',
  veteran: 'no',
  coverage: ['medicare'],
};

const answer = (page: Page, changes = {}) =>
  page.addInitScript((answers) => sessionStorage.setItem('fcc:v1:plan', JSON.stringify(answers)), { ...ANSWERS, ...changes });

test('shows the summary, 7 steps and matched places, and prints all of it', async ({ page }, testInfo) => {
  await answer(page);
  await page.goto('/plan/result');
  await expect(page.getByRole('heading', { level: 1, name: "Your parent's care plan" })).toBeVisible();
  await expect(page.getByText('For a parent in San Mateo County. Help needed: bathing or dressing, memory problems.')).toBeVisible();

  const short = page.getByRole('region', { name: 'The short version' });
  await expect(short).toContainText('Best fit: assisted living with memory care.');
  await expect(short).toContainText("Medicare doesn't pay for assisted living");
  await expect(short).toContainText('in San Mateo County was $597 a day in 2025');
  await expect(short).toContainText('Source: hcai.ca.gov, 17 February 2026');

  const steps = page.getByRole('region', { name: 'Your steps' });
  await expect(steps.locator('.step-list > li')).toHaveCount(7);
  await steps.getByRole('checkbox', { name: /Mark as done/ }).first().check();
  await expect(steps.getByText('1 of 7 steps done')).toBeVisible();

  const places = page.getByRole('region', { name: 'Places to start with' });
  const names = places.getByRole('heading', { level: 3 });
  await expect(names).toHaveText([/Emerald Retirement Residence/, /Atria at Foster Square/, /Seniors at Crane/]);
  await expect(places.getByRole('button', { name: 'Match 93 out of 100, draft. How we score' })).toBeVisible();
  await expect(places.getByText("Memory care isn't listed on its license.").first()).toBeVisible();
  await places.getByRole('tab', { name: 'Fit' }).click();
  await expect(names).toHaveText([/Atria at Foster Square/, /Emerald Retirement Residence/, /Seniors at Crane/]);
  await places.getByRole('tab', { name: 'Quality' }).click();
  await expect(names).toHaveText([/Seniors at Crane/, /Emerald Retirement Residence/, /Atria at Foster Square/]);
  await expect(places.getByRole('link', { name: 'share your experience' })).toHaveAttribute('href', '/share');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('result.png'), fullPage: true });

  // Ticks are kept, like the answers.
  await page.reload();
  await expect(steps.getByText('1 of 7 steps done')).toBeVisible();

  await page.getByRole('link', { name: 'Print or save as PDF' }).click();
  await expect(page).toHaveURL('/plan/print');
  const paper = page.getByRole('article');
  await expect(paper.locator('.paper-steps > li')).toHaveCount(7);
  await expect(paper.getByText('Emerald Retirement Residence')).toBeVisible();
  // What the plan page keeps behind "Show" is all on paper.
  await expect(paper.getByText('Medi-Cal has a savings limit')).toBeVisible();
  await expect(paper.getByText('Base monthly rent')).toBeVisible();
  await expect(paper.locator('details:not([open])')).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText(/savings at first|before launch/);
  await expectNoHorizontalScroll(page);
  await page.pdf({ path: testInfo.outputPath('plan.pdf') });
});

test('goes to the first question when there are no answers', async ({ page }) => {
  for (const path of ['/plan/result', '/plan/print']) {
    await page.goto(path);
    await expect(page).toHaveURL('/plan');
  }
});

test('shows Medicare stars, not our score, for nursing homes', async ({ page }) => {
  await answer(page, { help: ['rehab'] });
  await page.goto('/plan/result');
  const card = page.getByRole('article').filter({ hasText: 'San Mateo Medical Center D/P SNF' });
  await expect(card.locator('.stars-box')).toContainText('2 of 5 Medicare stars');
  await expect(card.locator('.stars-box .is-on')).toHaveCount(2);
  await expect(card.locator('.stars-box')).toContainText('No score yet');
  await expect(card.getByRole('button', { name: /out of 100/ })).toHaveCount(0);
});

test('keeps the plan and offers another try when the places do not load', async ({ page }) => {
  await answer(page);
  await page.route('**/data/index/*.json', (route) => route.abort());
  await page.goto('/plan/result');
  const places = page.getByRole('region', { name: 'Places to start with' });
  await expect(places.getByRole('status')).toContainText("We couldn't load the places");
  await expect(page.locator('.step-list > li')).toHaveCount(7);
  await page.unroute('**/data/index/*.json');
  await places.getByRole('button', { name: 'Try again' }).click();
  await expect(places.getByRole('heading', { level: 3, name: /Emerald Retirement Residence/ })).toBeVisible();
});
