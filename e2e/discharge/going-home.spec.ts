import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

const DISCLOSURE = 'Paid link: we may earn money if you buy.';

test('the checklist says which links pay us, at the top and beside each one', async ({ page }, testInfo) => {
  await page.goto('/discharge/going-home');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1 })).toHaveText('Going-home checklist');

  const links = main.locator('a[href*="amazon.com"]');
  await expect(links).toHaveCount(5);
  for (const link of await links.all()) {
    await expect(link).toHaveAttribute('rel', 'sponsored noopener');
    await expect(link.locator('xpath=..').getByText(DISCLOSURE)).toBeVisible();
  }

  // The notice comes before the first task, so before any paid link.
  const notice = main.getByRole('note').filter({ hasText: 'Some links on this page can pay us' });
  await expect(notice).toBeVisible();
  const firstBox = main.getByRole('checkbox').first();
  expect((await notice.boundingBox())!.y).toBeLessThan((await firstBox.boundingBox())!.y);

  await firstBox.check();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('going-home.png'), fullPage: true });
});

test('no other page has affiliate links', () => {
  const root = join(import.meta.dirname, '../..');
  const matching = (dir: string, ext: RegExp, pattern: RegExp) =>
    readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
      .filter((file) => ext.test(file) && pattern.test(readFileSync(join(root, dir, file), 'utf8')))
      .sort();
  const paid = /\brel=["'{`]+[^"'`>]*\bsponsored\b|\bamazon\.com\b|\bamzn\.to\b|OWNER_TAG/i;

  // Prerendered pages, as built.
  const built = matching('dist/client', /\.html$/, paid);
  expect(built).toContain('discharge/going-home.html');
  expect(built.filter((file) => !['discharge/going-home.html', 'guides/preventing-falls.html'].includes(file))).toEqual([]);

  // Pages rendered on request (facility, search, compare) have no built HTML, so check the source.
  // The guide template may use the component: the check above limits it to the fall-safety guide.
  const allowed = [
    'components/ui/AffiliateLink.astro',
    'content/guides/preventing-falls.md',
    'data/affiliates.ts',
    'pages/discharge/going-home.astro',
    'pages/guides/[slug].astro',
  ];
  const source = matching('src', /\.(astro|tsx?|md|json)$/, new RegExp(`${paid.source}|AffiliateLink|data/affiliates`, 'i'));
  expect(source).toContain('pages/discharge/going-home.astro');
  expect(source.filter((file) => !allowed.includes(file))).toEqual([]);
});
