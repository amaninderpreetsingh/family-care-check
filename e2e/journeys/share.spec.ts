import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

const D1 = '.wrangler/e2e/v3/d1/miniflare-D1DatabaseObject';

/** The `value` column of one row in the e2e server's app database. */
function appValue(sql: string, param: string): string {
  for (const file of readdirSync(D1).filter((name) => name.endsWith('.sqlite'))) {
    const db = new DatabaseSync(join(D1, file), { readOnly: true });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'dev_outbox'").get()) continue;
      return String(db.prepare(sql).get(param)?.value);
    } finally {
      db.close();
    }
  }
  throw new Error(`no dev_outbox in ${D1}`);
}

test('share an experience in 8 steps, confirm it from the email, and it waits for checks', async ({ page }, testInfo) => {
  test.slow(); // real Turnstile check
  const errors: string[] = [];
  page.on('console', (message) => message.type() === 'error' && errors.push(`${message.text()} ${message.location().url}`));
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const id = `journey-share-${testInfo.project.name}-${Date.now()}`;
  const review = `Test ${id}. Call bells were answered quickly.`;
  const main = page.getByRole('main');
  const title = main.getByRole('heading', { level: 1 });
  const next = () => main.getByRole('button', { name: 'Continue' }).click();
  /** The button works once the page has put the saved answers in, which clears anything chosen earlier. */
  const step = async (heading: string, button = 'Continue') => {
    await expect(title).toHaveText(heading);
    await expect(main.getByRole('button', { name: button })).toBeEnabled();
  };

  await page.goto('/share');
  await step('Share your experience');
  await page.getByLabel('Name of the nursing home or assisted living').pressSequentially('devonsh');
  await page.getByRole('radio', { name: /^Devonshire Oaks Nursing Center/ }).check();
  await next();
  await step('About you and this place');
  await page.getByRole('radio', { name: 'A family member or friend lives or lived there' }).check();
  await page.getByLabel('From').selectOption('2025');
  await page.getByLabel('To', { exact: true }).selectOption('Still there');
  await next();
  await step('How was it?');
  for (const topic of ['Care', 'Staff', 'Communication']) {
    await page.getByRole('group', { name: topic, exact: true }).getByRole('radio', { name: '4 out of 5' }).check();
  }
  await page.getByRole('group', { name: 'Would you choose it again?' }).getByRole('radio', { name: 'Yes' }).check();
  await next();
  await step('What did you pay? (optional)');
  await page.getByText('Type the amounts instead').click();
  await page.getByRole('radio', { name: 'Long-term care' }).check();
  await page.getByLabel('Dollars', { exact: true }).fill('410');
  await page.getByLabel('For each').selectOption('Day');
  await next();
  await step('Write your review');
  await page.getByLabel('Your review').fill(review);
  await next();
  await step('Your privacy');
  await next();
  await step('Confirm your email', 'Send the link');
  await page.getByLabel('Your email address').fill(`${id}@example.com`);
  await main.getByRole('button', { name: 'Send the link' }).click();
  await expect(title).toHaveText('Check your email', { timeout: 30_000 });

  const email = appValue('SELECT text AS value FROM dev_outbox WHERE to_email = ? ORDER BY id DESC', `${id}@example.com`);
  await page.goto(/http\S+\/api\/share\/verify\?t=\w+/.exec(email)![0]);
  await expect(title).toHaveText('Is this your review?');
  await expect(main).toContainText(review);
  await expect(main).toContainText('$410.00 a day');
  await main.getByRole('button', { name: 'Confirm' }).click();
  await expect(title).toHaveText('Thank you');
  await expect(main).toContainText('We check it against our review guidelines before it is published.');
  expect(appValue('SELECT status AS value FROM reviews WHERE body = ?', review)).toBe('awaiting_checks');
  expect(errors).toEqual([]);
});
