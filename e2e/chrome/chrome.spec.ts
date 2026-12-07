import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

const NAV = [
  ['Make a care plan', '/plan'],
  ['Look up a place', '/search'],
  ['Urgent help and hospital discharge', '/urgent'],
  ["Something's wrong at a facility", '/something-wrong'],
  ['Guides', '/guides'],
  ['Free help lines', '/help-lines'],
  ['Share your experience', '/share'],
  ['How we score', '/how-we-score'],
  ["What we can and can't tell you", '/data-we-use'],
] as const;

test('every page has the header, talk band and footer, fits the screen and sets no cookies', async ({ page, context }, testInfo) => {
  const phone = testInfo.project.name === 'phone';
  await page.goto('/styleguide/chrome');

  const header = page.getByRole('banner');
  await expect(header).toHaveCSS('background-color', 'rgb(13, 65, 68)');
  await expect(header.getByRole('link', { name: 'Family Care Check' })).toHaveAttribute('href', '/');
  await expect(header.getByText('Free state help line: 1-800-434-0222')).toBeVisible();
  await expect(header.getByRole('link', { name: '1-800-434-0222' })).toHaveAttribute('href', 'tel:+18004340222');
  await expect(header.getByRole('button', { name: 'Text size' })).toBeVisible();
  // Approved design: on phones Urgent help is in the menu, not the bar.
  await expect(header.getByRole('link', { name: 'Urgent help', exact: true })).toBeVisible({ visible: !phone });

  const talk = page.getByRole('region', { name: 'Prefer to talk?' });
  await expect(talk.getByRole('link', { name: '1-800-434-0222' })).toBeVisible();
  await expect(talk.getByRole('link', { name: '1-800-231-4024' })).toHaveAttribute('href', 'tel:+18002314024');
  const footer = page.getByRole('contentinfo');
  for (const line of [
    'Not paid by facilities',
    'Not medical or legal advice',
    "No ads. Facilities don't pay us. We never ask for your phone number. Rankings aren't for sale.",
    'No tracking. No cookies. No ads.',
  ]) {
    await expect(footer.getByText(line, { exact: true })).toBeVisible();
  }
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('chrome.png'), fullPage: true });

  await header.getByRole('button', { name: 'Menu' }).click();
  const links = page.getByRole('navigation', { name: 'Main' }).getByRole('link');
  await expect(links).toHaveText(NAV.map(([label]) => label));
  expect(await links.evaluateAll((all) => all.map((a) => a.getAttribute('href')))).toEqual(NAV.map(([, href]) => href));
  await expect(links.last()).toBeInViewport();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('menu.png') });

  expect(await context.cookies()).toEqual([]);
  await expect(page.locator('script:not([src]):not([type="application/ld+json"])')).toHaveCount(0);
});

test('the skip link comes first, and Esc closes the menu and the Aa panel back to their buttons', async ({ page }) => {
  await page.goto('/styleguide/chrome');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeFocused();
  // Dark text on the yellow focus colour, not the header's pale link colour.
  const helpLine = page.getByRole('banner').getByRole('link', { name: '1-800-434-0222' });
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(helpLine).toBeFocused();
  await expect(helpLine).toHaveCSS('color', 'rgb(35, 32, 28)');
  await page.getByRole('link', { name: 'Skip to main content' }).press('Enter');
  await expect(page.getByRole('main')).toBeFocused();
  await page.getByRole('link', { name: 'Go to the section' }).press('Enter');
  await expect(page.getByRole('heading', { name: 'A section' })).toBeFocused();

  for (const [name, key] of [['Menu', 'Enter'], ['Text size', 'Space']] as const) {
    const button = page.getByRole('banner').getByRole('button', { name });
    await button.focus();
    await page.keyboard.press(key);
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(button).toBeFocused();
  }
});
