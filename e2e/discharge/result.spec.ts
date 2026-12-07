import { expect, type Page, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

const WESTWOOD = 'westwood-post-acute-san-jose-ca';
const DEVONSHIRE = 'devonshire-oaks-nursing-center-redwood-city-ca';
const RENO = 'advanced-health-care-of-reno-reno-nv';
const JANIES = 'janies-home-foster-city-ca';

/** Opens /discharge/result with the list /discharge/check saved. */
async function open(page: Page, slugs: (string | null)[], stay = 'rehab') {
  const names = slugs.map((slug, i) => ({ raw_name: `Name ${i + 1}`, slug }));
  await page.goto('/healthz');
  await page.evaluate((list) => sessionStorage.setItem('fcc:v1:discharge', list), JSON.stringify({ names, stay }));
  await page.goto('/discharge/result');
}

test('confirmed names are ranked for rehab, with reasons, a call script, rights and a page to print', async ({ page, request }, testInfo) => {
  await open(page, [JANIES, WESTWOOD, DEVONSHIRE, RENO]);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1 })).toHaveText('Your list, ranked for a rehab stay');
  const ranked = main.getByRole('list', { name: 'Ranked places' });
  await expect(ranked.getByRole('heading', { level: 3 })).toHaveText([/Advanced Health Care of Reno/, /Devonshire Oaks/, /Westwood Post-Acute/]);

  const westwood = ranked.getByRole('article').filter({ has: page.getByRole('heading', { name: /Westwood/ }) });
  await expect(westwood).toContainText('Resident died; $60,000 fine, appealed');
  await expect(westwood).toContainText('Biggest plus: More registered-nurse time than the state average: 0.86 hours per resident per day, compared with 0.68.');
  await westwood.getByText('Show what we looked at').click();
  await expect(westwood.getByText('37.3% of its Medicare rehab patients went home. Medicare rates this worse than the national rate.')).toBeVisible();
  // Assisted living isn't a rehab option, so it gets no number.
  await expect(main.getByRole('region', { name: 'Not ranked' })).toContainText('Janie’s Home: assisted living doesn’t give rehab after a hospital stay.');
  await expect(main.getByRole('region', { name: 'The bottom line' })).toContainText('check Advanced Health Care of Reno first');

  const call = main.getByRole('region', { name: 'Call each place first' });
  await expect(call).toContainText('Do you have a bed open');
  await expect(call).toContainText('Do you take their coverage?');
  await expect(call).toContainText('Can you meet their needs?');
  await expect(main.getByText('The hospital’s list isn’t your only choice.')).toBeVisible();
  await expect(main.getByText('Whether a bed is open today.')).toBeVisible();
  await expect(main.getByText('Whether a place is in a Medicare Advantage plan’s network.')).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('result.png'), fullPage: true });

  await main.getByRole('link', { name: 'Print for the hospital' }).click();
  await expect(page).toHaveURL('/discharge/print');
  const paper = main.getByRole('article');
  await expect(paper.getByRole('heading', { level: 1 })).toHaveText('Our choices for rehab, in order');
  const choices = paper.getByRole('list', { name: 'Our choices' }).getByRole('listitem');
  await expect(choices).toHaveText([/^Advanced Health Care of Reno \(Reno, NV/, /^Devonshire Oaks/, /^Westwood.*Concern: Resident died/]);
  await expect(paper).not.toContainText('Janie’s Home');
  const print = main.getByRole('button', { name: 'Print this page' });
  await expect(print).toBeEnabled();
  await expectNoHorizontalScroll(page);
  await page.emulateMedia({ media: 'print' });
  await expect(print).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('print.png'), fullPage: true });

  // The owner can hide text from reports, so the facts never have any.
  const facts = await (await request.get(`/api/discharge/facts?slug=${WESTWOOD}`)).text();
  expect(facts).toContain('"rehab":[{');
  expect(facts).not.toMatch(/"(plain|quotes|source_sentences|text|know|record)":/);
});

test('a home that isn’t listed as taking Medicare is never suggested for rehab', async ({ page }) => {
  await page.route(`**/api/discharge/facts?slug=${DEVONSHIRE}`, async (route) => {
    const response = await route.fetch();
    const facts = (await response.json()) as { card: { flags: object } };
    await route.fulfill({ response, json: { ...facts, card: { ...facts.card, flags: { ...facts.card.flags, medicare: false } } } });
  });
  await open(page, [DEVONSHIRE, WESTWOOD]);
  const main = page.getByRole('main');
  const bottom = main.getByRole('region', { name: 'The bottom line' });
  const ranked = main.getByRole('list', { name: 'Ranked places' });
  await expect(ranked.getByRole('heading', { level: 3 })).toHaveText([/Westwood/, /Devonshire/]);
  await expect(ranked.getByText('Check first: It isn’t listed as taking Medicare.')).toBeVisible();
  await expect(bottom).toContainText('check Westwood Post-Acute first');
  await expect(bottom).not.toContainText('Devonshire');

  await open(page, [DEVONSHIRE]);
  await expect(bottom).toContainText('None of these nursing homes is listed as taking Medicare');
  await expect(bottom).not.toContainText('Devonshire');

  // With nothing ranked, there is nothing to print.
  await open(page, [JANIES]);
  await expect(bottom).toContainText('None of these places can be ranked for rehab.');
  await expect(main.getByRole('link', { name: 'Print for the hospital' })).toBeHidden();
  await page.goto('/discharge/print');
  await expect(main.getByRole('heading', { name: 'There are no ranked places to print' })).toBeVisible();
  await expect(main.getByRole('article')).toBeHidden();
});

test('long-term care keeps nursing homes and assisted living apart', async ({ page }, testInfo) => {
  await open(page, [JANIES, WESTWOOD, DEVONSHIRE], 'long_term');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1 })).toHaveText('Your list, ranked for long-term care');
  await expect(main.getByRole('list', { name: 'Ranked places' }).getByRole('heading', { level: 3 })).toHaveText([/Devonshire/, /Westwood/]);
  await expect(main.getByRole('list', { name: 'Assisted living' }).getByRole('heading', { level: 3 })).toHaveText([/Janie’s Home/]);
  await page.screenshot({ path: testInfo.outputPath('long-term.png'), fullPage: true });
});

test('nothing is ranked before every name is confirmed, or when a record doesn’t load', async ({ page }) => {
  await open(page, [WESTWOOD, null]);
  const main = page.getByRole('main');
  const ranked = main.getByRole('list', { name: 'Ranked places' });
  await expect(main.getByRole('heading', { name: 'Check the names first' })).toBeVisible();
  await expect(main.getByRole('link', { name: 'Check the names' })).toHaveAttribute('href', '/discharge/check');
  await expect(ranked).toBeHidden();

  // Half a list could put the wrong place first.
  const down = `**/api/discharge/facts?slug=${RENO}`;
  await page.route(down, (route) => route.fulfill({ status: 500 }));
  await open(page, [WESTWOOD, RENO]);
  await expect(main.getByRole('heading', { name: 'We couldn’t load the records' })).toBeVisible();
  await expect(ranked).toBeHidden();
  await page.unroute(down);
  await main.getByRole('button', { name: 'Try again' }).click();
  await expect(ranked.getByRole('heading', { level: 3 })).toHaveText([/Reno/, /Westwood/]);
});
