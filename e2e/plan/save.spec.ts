import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

const D1 = '.wrangler/e2e/v3/d1/miniflare-D1DatabaseObject';

/** The link emailed to this address, from the e2e server's dev_outbox. */
function emailedLink(address: string): string {
  for (const file of readdirSync(D1).filter((name) => name.endsWith('.sqlite'))) {
    const db = new DatabaseSync(join(D1, file), { readOnly: true });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'dev_outbox'").get()) continue;
      const email = db.prepare('SELECT text FROM dev_outbox WHERE to_email = ? ORDER BY id DESC').get(address);
      return /http\S+(\/plan\/saved\/[\w-]+\?t=\w+)/.exec(String(email?.text))![1]!;
    } finally {
      db.close();
    }
  }
  throw new Error(`no dev_outbox in ${D1}`);
}

const ANSWERS = {
  who: 'parent',
  where: { zip: '94404', max_miles: 5, lat: 37.5585, lng: -122.2711, county: 'San Mateo' },
  help: ['bathing', 'memory'],
  when: 'months',
  coverage: ['medicare'],
};

test('emails a private link that opens the plan in a new browser, until the plan is deleted', async ({ page, browser, baseURL }, testInfo) => {
  test.slow(); // real Turnstile checks
  const email = `plan-${testInfo.project.name}-${Date.now()}@example.com`;
  await page.emulateMedia({ reducedMotion: 'reduce' }); // no page transition in the screenshots
  await page.goto('/plan/save');
  await expect(page).toHaveURL('/plan'); // no answers yet
  await page.evaluate((json) => {
    sessionStorage.setItem('fcc:v1:plan', json);
    sessionStorage.setItem('fcc:v1:plan-steps', '["counselor"]');
  }, JSON.stringify(ANSWERS));
  await page.goto('/plan/save');

  const send = page.getByRole('button', { name: 'Send the link' });
  await page.getByLabel('Your email address').fill('mary@');
  await send.click();
  await expect(page.getByText('Enter an email address like name@example.com')).toBeVisible();
  await page.getByLabel('Your email address').fill(email);
  await page.getByText('Also send it to a family member').click();
  await page.getByLabel('Family member’s email (optional)').fill(`family-${email}`);
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('save.png'), fullPage: true });
  await send.click();
  await expect(page.getByRole('heading', { name: 'Link sent' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('main')).not.toContainText(email);
  await page.screenshot({ path: testInfo.outputPath('sent.png'), fullPage: true });

  // Another device.
  const link = emailedLink(email);
  const context = await browser.newContext({ baseURL: baseURL!, viewport: page.viewportSize(), reducedMotion: 'reduce' });
  const other = await context.newPage();
  const title = (name: string) => expect(other.getByRole('heading', { level: 1, name })).toBeVisible();
  await other.goto(link.replace(/t=.{8}/, 't=00000000'));
  await title('This link doesn’t open a plan');
  await other.screenshot({ path: testInfo.outputPath('no-plan.png'), fullPage: true });

  await other.goto(link);
  await title('Your saved plan');
  expect(await other.content()).not.toContain(email);
  await expectNoHorizontalScroll(other);
  await other.screenshot({ path: testInfo.outputPath('saved.png'), fullPage: true });
  await other.getByRole('button', { name: 'Open my plan' }).click();
  await expect(other).toHaveURL('/plan/result');
  expect(await other.evaluate(() => document.referrer)).not.toContain('t=');
  await title("Your parent's care plan");
  await expect(other.getByText('For a parent in San Mateo County. Help needed: bathing or dressing, memory problems.')).toBeVisible();
  await expect(other.getByText('1 of 7 steps done')).toBeVisible();

  await other.goto(link);
  await other.getByText('Delete this plan').click();
  await other.getByRole('button', { name: 'Delete the plan' }).click();
  await title('Your plan is deleted');
  await expect(other).not.toHaveURL(/t=/);
  await other.screenshot({ path: testInfo.outputPath('deleted.png'), fullPage: true });
  await other.goto(link);
  await title('This link doesn’t open a plan');
  // The family member's copy is their own.
  await other.goto(emailedLink(`family-${email}`));
  await title('Your saved plan');
  await context.close();
});
