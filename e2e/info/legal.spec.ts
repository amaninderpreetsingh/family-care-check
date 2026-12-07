import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

const pages = [
  {
    path: '/review-guidelines',
    h1: 'Review guidelines',
    says: ['We never remove a review for being negative', 'without a person reading it first'],
  },
  {
    path: '/privacy',
    h1: 'Privacy',
    says: [
      // CalOPPA: what we collect, who gets it, how to change it, how changes are announced, the date, tracking signals.
      'What we collect',
      'Who handles information for us',
      'See, change or delete your information',
      'Changes to this page',
      'In effect from 7 December 2026',
      'we honor Global Privacy Control and Do Not Track',
      'Cloudflare',
      'Resend',
      'Sentry',
      'Google',
      'Anthropic',
      'no AI company has a copy to keep',
    ],
  },
  { path: '/terms', h1: 'Terms of use', says: ['Not medical, legal or financial advice'] },
];

for (const { path, h1, says } of pages) {
  test(`${path} is marked as a draft and says what it must`, async ({ page }, testInfo) => {
    expect((await page.goto(path))?.status()).toBe(200);
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { level: 1 })).toHaveText(h1);
    await expect(main.getByRole('note').getByRole('heading', { name: 'Draft' })).toBeVisible();
    for (const text of says) await expect(main).toContainText(text);
    await expectNoHorizontalScroll(page);
    await page.screenshot({ path: testInfo.outputPath('page.png'), fullPage: true });
  });
}

test('an unknown address returns 404, with a search that works', async ({ page }, testInfo) => {
  expect((await page.goto('/no-such-page'))?.status()).toBe(404);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1 })).toHaveText('We can’t find that page');
  await expect(main.getByRole('link', { name: 'Free help lines' })).toHaveAttribute('href', '/help-lines');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('page.png'), fullPage: true });
  await main.getByRole('textbox', { name: 'City, ZIP code or place name' }).fill('Foster City');
  await main.getByRole('button', { name: 'Search' }).click();
  await expect(page).toHaveURL(/\/search\?q=Foster\+City$/);
});

test('the 500 page says it is our fault and gives a phone number', async ({ page }, testInfo) => {
  await page.goto('/500');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1 })).toHaveText('Something went wrong on our side');
  await expect(main.getByRole('link', { name: '1-800-434-0222' })).toHaveAttribute('href', 'tel:+18004340222');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('page.png'), fullPage: true });
});
