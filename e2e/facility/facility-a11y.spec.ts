import { expect, test } from '@playwright/test';

// X2 runs axe on every page. Westwood has the longest record of the fixtures.
const PATH = '/facility/westwood-post-acute-san-jose-ca';

test('one h1, headings in order, a section menu that works from the keyboard, cached and under 150 KB', async ({ page, request }, testInfo) => {
  await page.goto(PATH);
  const levels = await page
    .locator('main :is(h1, h2, h3, h4, h5, h6)')
    .evaluateAll((headings) => headings.map((h) => Number(h.tagName[1])));
  expect(levels.filter((level) => level === 1)).toHaveLength(1);
  expect(levels.filter((level, i) => i > 0 && level > levels[i - 1]! + 1)).toEqual([]);
  // Every link within the page goes somewhere.
  const dead = await page
    .locator('main a[href^="#"]')
    .evaluateAll((links) => links.map((a) => a.getAttribute('href')!).filter((href) => !document.getElementById(href.slice(1))));
  expect(dead).toEqual([]);

  if (testInfo.project.name === 'phone') {
    const toggle = page.getByRole('button', { name: /On this page/ });
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  }
  await page.getByRole('navigation', { name: 'On this page' }).getByRole('link', { name: 'Full record' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'The full record' })).toBeFocused();

  const again = await request.get(PATH);
  expect(again.headers()['x-fcc-cache']).toBe('HIT');
  expect((await again.body()).byteLength).toBeLessThanOrEqual(150 * 1024);
});
