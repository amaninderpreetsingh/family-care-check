import { expect, type Page, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

const heading = (page: Page, name: string) => expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
const next = (page: Page) => page.getByRole('button', { name: 'Continue' }).click();
const saved = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.getItem('fcc:v1:plan') ?? '{}') as unknown);

test('keeps answers tapped before the script loads, here and when sharing', async ({ page }) => {
  let load = () => {};
  let held = new Promise<void>((resolve) => (load = resolve));
  await page.route(/\.js$/, async (route) => {
    if (!route.request().url().endsWith('/head.js')) await held;
    await route.continue();
  });
  await page.goto('/plan/help', { waitUntil: 'commit' });
  await page.getByRole('checkbox', { name: 'Memory problems' }).check();
  load();
  await expect(page.getByRole('button', { name: 'Continue' })).toBeEnabled();
  await expect(page.getByRole('checkbox', { name: 'Memory problems' })).toBeChecked();
  expect(await saved(page)).toEqual({ help: ['memory'] });

  const facility = { slug: 'x', name: 'Example Home', city: 'Foster City', kind: 'rcfe', capacity: 80 };
  await page.evaluate((draft) => sessionStorage.setItem('fcc:v1:share', draft), JSON.stringify({ facility }));
  held = new Promise<void>((resolve) => (load = resolve));
  await page.goto('/share/privacy', { waitUntil: 'commit' });
  await page.getByRole('radio', { name: /first name/ }).check();
  load();
  // The name field depends on that choice.
  await expect(page.locator('#first-name')).toBeVisible();
  await expect(page.getByRole('radio', { name: /first name/ })).toBeChecked();
});

test('asks one question per page, keeps the answers, and ends at the plan', async ({ page }, testInfo) => {
  await page.goto('/plan');
  await heading(page, 'Who is this plan for?');

  // Nothing chosen: the summary gets focus and links to the field.
  await next(page);
  const problem = page.getByRole('alert').filter({ hasText: "There's a problem" });
  await expect(problem).toBeFocused();
  await problem.getByRole('link', { name: 'Choose who this plan is for' }).click();
  await expect(page.getByRole('radio', { name: 'Me', exact: true })).toBeFocused();
  await page.getByRole('radio', { name: 'My parent' }).check();
  await next(page);

  await heading(page, 'Where would care be?');
  const zip = page.getByLabel('ZIP code');
  await zip.fill('9440');
  await next(page);
  await problem.getByRole('link', { name: 'Enter a 5-digit ZIP code, like 94404' }).click();
  await expect(zip).toBeFocused();
  await expect(zip).toHaveAttribute('aria-invalid', 'true');
  await expect(zip).toHaveAccessibleDescription(/Enter a 5-digit ZIP code/);
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('zip-error.png'), fullPage: true });
  await zip.fill('94404');
  await page.getByRole('radio', { name: '30 miles' }).check();
  await next(page);

  await heading(page, 'What help is needed?');
  await page.getByRole('checkbox', { name: 'Help with bathing or dressing' }).check();
  await page.getByRole('checkbox', { name: 'Memory problems' }).check();

  // Back keeps this page's answers too.
  await page.getByRole('link', { name: 'Back', exact: true }).click();
  await expect(zip).toHaveValue('94404');
  await expect(page.getByRole('radio', { name: '30 miles' })).toBeChecked();
  await next(page);
  await expect(page.getByRole('checkbox', { name: 'Memory problems' })).toBeChecked();
  await next(page);

  for (const [question, answer] of [
    ['When is care needed?', 'In the next few months'],
    ['About how much is in savings?', '$50,000 to $250,000'],
    ['About how much money comes in each month?', 'Prefer not to say'],
    ['Do they own a home?', 'Yes'],
    ['Are they a veteran, or the spouse of one?', 'Not sure'],
  ] as const) {
    await heading(page, question);
    await page.getByRole('radio', { name: answer }).check();
    if (answer.startsWith('$')) await page.screenshot({ path: testInfo.outputPath('savings.png'), fullPage: true });
    await next(page);
  }

  await heading(page, 'What coverage do they have now?');
  await page.getByRole('checkbox', { name: 'Original Medicare' }).check();
  await page.getByRole('button', { name: 'See my plan' }).click();
  // No answers in the address: addresses end up in logs.
  await expect(page).toHaveURL('/plan/result');
  expect(await saved(page)).toEqual({
    who: 'parent',
    where: { zip: '94404', max_miles: 30, lat: 37.5585, lng: -122.2711, county: 'San Mateo' },
    help: ['bathing', 'memory'],
    when: 'months',
    savings: '50k_250k',
    income: 'no_answer',
    home: 'yes',
    veteran: 'not_sure',
    coverage: ['medicare'],
  });
});
