import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

declare global {
  interface Window {
    /** <html> settings at the moment <body> appeared, so before anything was painted. */
    beforePaint?: { theme: string | null; motion: string | null; size: string };
    spoken: string[];
  }
}

test('text size, colors and motion apply at once and are there before the next page paints', async ({ page }, testInfo) => {
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await page.addInitScript(() => {
    new MutationObserver((_, observer) => {
      if (!document.body) return;
      observer.disconnect();
      const root = document.documentElement;
      window.beforePaint = { theme: root.getAttribute('data-theme'), motion: root.getAttribute('data-motion'), size: root.style.fontSize };
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto('/styleguide/chrome');
  const html = page.locator('html');
  const press = (name: string) => page.getByRole('button', { name, exact: true }).click();

  await press('Text size');
  await press('Larger text');
  await expect(html).toHaveCSS('font-size', '20px');
  await press('Largest text');
  await expect(html).toHaveCSS('font-size', '24px');
  // The way back must stay on the screen.
  await expect(page.getByRole('button', { name: 'Normal text' })).toBeInViewport({ ratio: 1 });
  await press('Dark');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  // A quick second click counts too.
  const light = await page.getByRole('button', { name: 'Light', exact: true }).boundingBox();
  const dark = await page.getByRole('button', { name: 'Dark', exact: true }).boundingBox();
  if (!light || !dark) throw new Error('the color buttons are not on the screen');
  await page.mouse.click(light.x + 20, light.y + 20);
  await page.mouse.click(dark.x + 20, dark.y + 20, { delay: 60 });
  await expect(page.getByRole('button', { name: 'Dark', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await press('Reduced');
  await expect(html).toHaveAttribute('data-motion', 'reduce');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('dark-150.png') });

  await page.goto('/styleguide/chrome?next');
  expect(await page.evaluate(() => window.beforePaint)).toEqual({ theme: 'dark', motion: 'reduce', size: '150%' });

  // Light wins over a dark device.
  await page.emulateMedia({ colorScheme: 'dark' });
  await press('Text size');
  await press('Light');
  await expect(html).not.toHaveAttribute('data-theme');
  await page.goto('/styleguide/chrome');
  expect(await page.evaluate(() => window.beforePaint?.theme)).toBeNull();
});

test('Read aloud speaks the main content and stops on a second press', async ({ page }) => {
  // Test browsers have no voices, so record what would be spoken.
  await page.addInitScript(() => {
    window.spoken = [];
    Object.defineProperty(window, 'speechSynthesis', {
      value: {
        speak: (u: SpeechSynthesisUtterance) => window.spoken.push(u.text),
        cancel: () => window.spoken.push('(cancel)'),
      },
    });
  });
  await page.goto('/styleguide/chrome');
  await page.getByRole('button', { name: 'Text size' }).click();
  await page.getByRole('button', { name: 'Read aloud' }).click();

  const stop = page.getByRole('button', { name: 'Stop reading' });
  await expect(stop).toHaveAttribute('aria-pressed', 'true');
  const spoken = await page.evaluate(() => window.spoken.filter((t) => t !== '(cancel)'));
  expect(spoken[0]).toBe('Site chrome');
  expect(spoken.join(' ')).toContain('This is the last sentence of the long paragraph.');
  expect(spoken.join(' ')).not.toContain('Prefer to talk?');
  // Chrome goes silent partway through a long utterance.
  expect(Math.max(...spoken.map((t) => t.length))).toBeLessThanOrEqual(200);

  await stop.click();
  await expect(page.getByRole('button', { name: 'Read aloud' })).toHaveAttribute('aria-pressed', 'false');
  expect(await page.evaluate(() => window.spoken.at(-1))).toBe('(cancel)');
});
