import { expect, type Page } from '@playwright/test';

/** Fails if the page is wider than the screen. */
export async function expectNoHorizontalScroll(page: Page): Promise<void> {
  // Compare with the configured viewport: a phone browser zooms out to fit wide
  // content, which makes innerWidth grow along with the page.
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('expectNoHorizontalScroll needs a fixed viewport');
  const width = await page.evaluate(() =>
    Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
  );
  expect(width, 'page width').toBeLessThanOrEqual(viewport.width);
}
