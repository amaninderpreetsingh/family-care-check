import { expect, test } from '@playwright/test';

test('answer the questions, get a plan, print it and save it by email', async ({ page }, testInfo) => {
  test.slow(); // real Turnstile check
  const errors: string[] = [];
  page.on('console', (message) => message.type() === 'error' && errors.push(`${message.text()} ${message.location().url}`));
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    window.print = () => document.documentElement.setAttribute('data-printed', '');
  });
  const main = page.getByRole('main');
  const title = main.getByRole('heading', { level: 1 });
  const next = () => main.getByRole('button', { name: 'Continue' }).click();
  /** The button works once the page has put the saved answers in, which clears anything chosen earlier. */
  const step = async (heading: string, button = 'Continue') => {
    await expect(title).toHaveText(heading);
    await expect(main.getByRole('button', { name: button })).toBeEnabled();
  };

  await page.goto('/');
  await main.getByRole('link', { name: 'Start my care plan' }).click();
  await step('Who is this plan for?');
  await page.getByRole('radio', { name: 'My parent' }).check();
  await next();
  await step('Where would care be?');
  await page.getByLabel('ZIP code').fill('94404');
  await next();
  await step('What help is needed?');
  await page.getByRole('checkbox', { name: 'Memory problems' }).check();
  await next();
  for (const [question, answer] of [
    ['When is care needed?', 'In the next few months'],
    ['About how much is in savings?', '$50,000 to $250,000'],
    ['About how much money comes in each month?', 'Prefer not to say'],
    ['Do they own a home?', 'Yes'],
    ['Are they a veteran, or the spouse of one?', 'Not sure'],
  ] as const) {
    await step(question);
    await page.getByRole('radio', { name: answer }).check();
    await next();
  }
  await step('What coverage do they have now?', 'See my plan');
  await page.getByRole('checkbox', { name: 'Original Medicare' }).check();
  await page.getByRole('button', { name: 'See my plan' }).click();

  await expect(title).toHaveText("Your parent's care plan");
  await expect(main.getByRole('region', { name: 'Places to start with' }).getByRole('heading', { level: 3 }).first()).toBeVisible();
  await main.getByRole('link', { name: 'Print or save as PDF' }).click();
  await expect(page).toHaveURL('/plan/print');
  await expect(main.getByRole('article')).toContainText('Atria at Foster Square');
  await main.getByRole('button', { name: 'Print or save as PDF' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-printed', '');

  await main.getByRole('link', { name: 'Back to the plan' }).click();
  await main.getByRole('link', { name: 'Save by email' }).first().click();
  await expect(title).toHaveText('Save your plan');
  await page.getByLabel('Your email address').fill(`journey-plan-${testInfo.project.name}-${Date.now()}@example.com`);
  await main.getByRole('button', { name: 'Send the link' }).click();
  await expect(main.getByRole('heading', { name: 'Link sent' })).toBeVisible({ timeout: 30_000 });
  expect(errors).toEqual([]);
});
