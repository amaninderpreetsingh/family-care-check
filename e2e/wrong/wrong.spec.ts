import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

const problems = [
  { option: /^They’re being asked to leave/, path: 'being-asked-to-leave', h1: 'Being asked to leave a nursing home or assisted living', letter: 'I do not agree with this move.' },
  { option: /^Poor care or a safety problem/, path: 'care-problems', h1: 'Poor care or a safety problem', letter: 'What you will change, and by what date.' },
  { option: /^Abuse or neglect/, path: 'abuse-or-neglect', h1: 'Abuse or neglect in a care home', letter: 'Who you have reported this to, and when.' },
  { option: /^A billing or money problem/, path: 'billing', h1: 'A billing or money problem with a care home', letter: 'I do not agree with this charge' },
];

// Suggestions close when the page scrolls, and Playwright types while a smooth scroll is still running.
test.use({ contextOptions: { reducedMotion: 'reduce' } });

for (const { option, path, h1, letter } of problems) {
  test(`${path}: steps, who to call, the letter and the home's record`, async ({ page }, testInfo) => {
    await page.addInitScript(() => {
      window.print = () => document.documentElement.setAttribute('data-printed', '');
    });
    await page.goto('/something-wrong');
    const main = page.getByRole('main');
    await expect(main.getByRole('link', { name: 'Call 911' })).toHaveAttribute('href', 'tel:911');
    await main.getByRole('link', { name: option }).click();
    await expect(page).toHaveURL(new RegExp(`/something-wrong/${path}$`));
    await expect(main.getByRole('heading', { level: 1 })).toHaveText(h1);
    await expect(main.getByRole('region', { name: 'Step by step' }).getByRole('listitem').first()).toBeVisible();

    const who = main.getByRole('region', { name: 'Who to call' });
    await expect(who.getByRole('link', { name: '1-800-231-4024' })).toHaveAttribute('href', 'tel:+18002314024');
    await expect(who.getByRole('link', { name: '1-800-236-9747' })).toBeVisible();
    await expect(who.getByRole('link', { name: '1-844-538-8766' })).toBeVisible();
    await expectNoHorizontalScroll(page);

    // Keep what is copied on the page: tests running side by side share one real clipboard.
    await page.evaluate(() => {
      navigator.clipboard.writeText = (text) => {
        document.documentElement.setAttribute('data-copied', text);
        return Promise.resolve();
      };
    });
    await page.waitForLoadState(); // the button's script
    await main.getByRole('button', { name: 'Copy the letter' }).click();
    await expect(main.getByText('Letter copied. Paste it into an email or a document.')).toHaveRole('status');
    const copied = (await page.locator('html').getAttribute('data-copied')) ?? '';
    expect(copied).toMatch(/^\[Date\]\n\nTo: \[Administrator’s name\]\n/);
    expect(copied).toContain(letter);
    await page.screenshot({ path: testInfo.outputPath(`${path}.png`), fullPage: true });

    await main.getByRole('button', { name: 'Print this guide' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-printed', '');

    await main.getByRole('combobox', { name: 'City, ZIP code or facility name' }).pressSequentially('Devonshire');
    await expect(page.getByRole('option', { name: /Devonshire Oaks/ })).toHaveAttribute(
      'href',
      '/facility/devonshire-oaks-nursing-center-redwood-city-ca',
    );
  });
}

test('says so when the letter can’t be copied', async ({ page }) => {
  await page.goto('/something-wrong/billing');
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error('blocked'));
  });
  await page.getByRole('button', { name: 'Copy the letter' }).click();
  await expect(page.getByText('Could not copy. Select the letter text and copy it yourself.')).toHaveRole('status');
});
