import { expect, type Page, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

/** Opens the page with the list /discharge saved. */
async function open(page: Page, names: string[]) {
  await page.goto('/healthz');
  await page.evaluate((list) => {
    sessionStorage.setItem('fcc:v1:discharge', JSON.stringify({ names: list.map((raw_name) => ({ raw_name, slug: null })) }));
  }, names);
  await page.goto('/discharge/check');
}
const saved = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.getItem('fcc:v1:discharge') ?? '{}') as unknown);

test('every name is confirmed, fixed or skipped before ranking', async ({ page }, testInfo) => {
  await open(page, ['Westwood Post Acute', 'Devonshire Oaks Nursing Ctr', 'Advanced Hlth Care Rno', 'Zzyzx Pavilion', 'Page 1 of 2']);
  await expect(page.getByRole('heading', { level: 1, name: 'We found 5 names. Please check them.' })).toBeVisible();
  const row = (text: string) => page.getByRole('listitem').filter({ hasText: `Your list says: “${text}”` });
  const rank = page.getByRole('button', { name: /^Rank / });
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('check.png'), fullPage: true });

  // Nothing counts as confirmed until the family says so, not even an exact match.
  expect(await saved(page)).toMatchObject({ names: Array(5).fill({ slug: null }) });
  await rank.click();
  const problem = page.getByRole('alert').filter({ hasText: 'Confirm, fix or skip 5 more names first.' });
  await expect(problem).toBeFocused();
  await problem.getByRole('button', { name: 'Go to the next name to check' }).click();
  await expect(row('Westwood Post Acute')).toBeFocused();

  await page.getByRole('button', { name: 'Yes, the 2 exact matches are right' }).click();
  await expect(row('Westwood Post Acute')).toContainText('Added Westwood Post-Acute, San Jose');
  await expect(row('Devonshire Oaks Nursing Ctr')).toContainText('Added Devonshire Oaks Nursing Center, Redwood City');

  const reno = row('Advanced Hlth Care Rno');
  await expect(reno).toContainText('Is this Advanced Health Care of Reno, Reno, NV?');
  await reno.getByRole('button', { name: 'Yes, that’s it' }).click();

  const wrong = row('Zzyzx Pavilion');
  await expect(wrong).toContainText('We couldn’t find this place.');
  await wrong.getByRole('textbox').fill('Janies Home, Foster City');
  await wrong.getByRole('button', { name: 'Search' }).click();
  await wrong.getByRole('button', { name: 'Yes, that’s it' }).click();
  await expect(wrong).toContainText('Added Janie’s Home, Foster City');

  await rank.click();
  await expect(page.getByRole('alert').filter({ hasText: 'Confirm, fix or skip 1 more name first.' })).toBeFocused();
  await row('Page 1 of 2').getByRole('button', { name: 'Skip this one' }).click();
  await page.getByRole('radio', { name: 'Long-term care' }).check();
  await page.screenshot({ path: testInfo.outputPath('checked.png'), fullPage: true });

  // Coming back keeps what was confirmed.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'We found 4 names.' })).toBeVisible();
  await expect(row('Advanced Hlth Care Rno')).toContainText('Added Advanced Health Care of Reno, Reno, NV');
  await page.getByRole('button', { name: 'Rank these 4 places' }).click();
  await expect(page).toHaveURL('/discharge/result');
  expect(await saved(page)).toEqual({
    stay: 'long_term',
    names: [
      { raw_name: 'Westwood Post Acute', slug: 'westwood-post-acute-san-jose-ca' },
      { raw_name: 'Devonshire Oaks Nursing Ctr', slug: 'devonshire-oaks-nursing-center-redwood-city-ca' },
      { raw_name: 'Advanced Hlth Care Rno', slug: 'advanced-health-care-of-reno-reno-nv' },
      { raw_name: 'Zzyzx Pavilion', slug: 'janies-home-foster-city-ca' },
    ],
  });
});

test('a list we can’t read, and no list at all', async ({ page }, testInfo) => {
  await open(page, ['Xq zzv', '~~ 11 |']);
  await expect(page.getByRole('heading', { name: 'We couldn’t read the names on this list' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Take the photo again' })).toHaveAttribute('href', '/discharge');
  await expect(page.getByRole('link', { name: 'Type the names instead' })).toHaveAttribute('href', '/discharge#names');
  await page.screenshot({ path: testInfo.outputPath('unreadable.png'), fullPage: true });

  await open(page, []);
  await expect(page.getByRole('heading', { name: 'There are no names to check yet' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Rank / })).toBeHidden();
});

test('too many lookups in a minute keeps the list and offers another try', async ({ page }) => {
  await page.route('**/api/discharge/match', (route) => route.fulfill({ status: 429, json: { error: 'rate_limited' } }), { times: 1 });
  await open(page, ['Westwood Post Acute']);
  await expect(page.getByRole('alert').filter({ hasText: 'We couldn’t look up the names' })).toContainText('Your list is still here.');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'We found 1 name. Please check it.' })).toBeVisible();
});
