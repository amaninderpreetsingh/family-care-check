import { expect, test } from '@playwright/test';
import { expectNoA11yViolations } from './helpers/a11y';
import { expectNoHorizontalScroll } from './helpers/layout';

const SIZES: Record<string, { width: number; height: number }> = {
  phone: { width: 390, height: 844 },
  desktop: { width: 1440, height: 900 },
};

test('the site check page loads, fits the screen and is accessible', async ({ page }, testInfo) => {
  expect(page.viewportSize()).toEqual(SIZES[testInfo.project.name]);
  const response = await page.goto('/healthz');
  expect(response?.status()).toBe(200);
  await expect(page.getByRole('heading', { level: 1, name: 'Site check' })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await expectNoA11yViolations(page);
  await page.screenshot({ path: testInfo.outputPath('healthz.png') });
});

test('the layout helper notices sideways scroll', async ({ page }) => {
  await page.goto('/healthz');
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<div style="width:2000px">wide</div>');
  });
  await expect(expectNoHorizontalScroll(page)).rejects.toThrow('page width');
});

test('design tokens and fonts reach the page, with no inline scripts', async ({ page }) => {
  await page.goto('/healthz');
  const teal = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--teal-700').trim().toLowerCase(),
  );
  expect(teal).toBe('#125457');
  const loaded = await page.evaluate(async () => {
    const faces = await Promise.all([
      document.fonts.load('16px "Source Serif 4 Variable"'),
      document.fonts.load('16px "Atkinson Hyperlegible Next Variable"'),
      document.fonts.load('italic 16px "Atkinson Hyperlegible Next Variable"'),
    ]);
    return faces.map((f) => f.length);
  });
  expect(loaded).toEqual([1, 1, 1]);
  await expect(page.locator('script:not([src])')).toHaveCount(0);
});

test('the health API answers with both databases up', async ({ request }) => {
  const response = await request.get('/api/health');
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true });
  expect(response.headers()['cache-control']).toBe('no-store');
});

test('the OCR files are served from this site', async ({ request }) => {
  for (const file of [
    'worker.min.js',
    'tesseract-core-lstm.wasm.js',
    'tesseract-core-simd-lstm.wasm.js',
    'tesseract-core-relaxedsimd-lstm.wasm.js',
    'eng.traineddata.gz',
  ]) {
    expect((await request.head(`/vendor/tesseract/${file}`)).status(), file).toBe(200);
  }
});
