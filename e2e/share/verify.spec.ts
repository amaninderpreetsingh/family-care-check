import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

const D1 = '.wrangler/e2e/v3/d1/miniflare-D1DatabaseObject';

/** The newest link emailed to this address, from the e2e server's dev_outbox. */
function emailedLink(address: string): string {
  for (const file of readdirSync(D1).filter((name) => name.endsWith('.sqlite'))) {
    const db = new DatabaseSync(join(D1, file), { readOnly: true });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'dev_outbox'").get()) continue;
      const email = db.prepare('SELECT text FROM dev_outbox WHERE to_email = ? ORDER BY id DESC').get(address);
      return /http\S+\/api\/share\/verify\?t=\w+/.exec(String(email?.text))![0];
    } finally {
      db.close();
    }
  }
  throw new Error(`no dev_outbox in ${D1}`);
}

test('the emailed link shows the review, Confirm sends it once, and then the link has expired', async ({ page, request }, testInfo) => {
  // No page transition, which would blur the screenshots.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(`${name}.png`), fullPage: true });
  const title = (name: string) => expect(page.getByRole('heading', { level: 1, name })).toBeVisible();

  const email = `verify-${testInfo.project.name}-${Date.now()}@example.com`;
  const send = async (review_text: string) => {
    const draft = {
      facility: { slug: 'westwood-post-acute-san-jose-ca', name: 'Westwood Post-Acute', city: 'San Jose', kind: 'snf', capacity: null },
      relationship: 'family',
      insider: false,
      from_year: 2024,
      to_year: 'now',
      ratings: { care: 2 },
      choose_again: 'no',
      price: { stay: 'long_term', rate: { amount: 412.5, per: 'day' } },
      review_text,
      show_as: 'anonymous',
      publish: 'after_move_out',
    };
    const response = await request.post('/api/share', {
      multipart: { draft: JSON.stringify(draft), email, 'cf-turnstile-response': 'XXXX.DUMMY.TOKEN.XXXX' },
    });
    expect(response.status(), await response.text()).toBe(200);
    return emailedLink(email);
  };
  const link = await send('Test. <b>Call lights</b> took an hour.');
  const second = await send('Test. Words typed by a stranger.');

  // Some mail programs open every link first. That must not use it up.
  await request.get(link);
  await page.goto(link);
  await title('Is this your review?');
  const main = page.getByRole('main');
  await expect(main).toContainText('Westwood Post-Acute');
  await expect(main).toContainText('Test. <b>Call lights</b> took an hour.');
  await expect(main).toContainText('$412.50 a day');
  await expect(main).toContainText('care 2 of 5');
  await expect(main).toContainText('Only after the move-out');
  await expect(main.getByRole('textbox')).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  await shot('confirm');

  // Leaving without confirming must not pass the token on.
  await page.getByRole('banner').getByRole('link').first().click();
  await expect(page).not.toHaveURL(/verified/);
  expect(await page.evaluate(() => document.referrer)).toBe(new URL('/', page.url()).href);
  await page.goto(link);
  await page.getByRole('button', { name: 'Confirm' }).click();
  await title('Thank you');
  await expect(page).toHaveURL('/share/verified?done=confirmed');
  await shot('confirmed');

  await page.goto(second);
  await expect(main).toContainText('Words typed by a stranger');
  await page.getByRole('button', { name: 'Confirm' }).click();
  await title('You already sent a review of this place');
  await shot('already');

  await page.goto(link);
  await title('This link no longer works');
  await expect(page.getByRole('button', { name: 'Confirm' })).toHaveCount(0);
  await expect(main.getByRole('link', { name: 'Share your experience' })).toHaveAttribute('href', '/share');
  await expectNoHorizontalScroll(page);
  await shot('expired');
});
