import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

test('Atria: each license links to the other, and the new one carries the old one’s citations', async ({ page }, testInfo) => {
  await page.goto('/facility/atria-at-foster-square-foster-city-ca');
  const banner = (title: string) => page.getByRole('note').getByText(title, { exact: true });
  const changed = 'This home’s license changed on 24 July 2026';
  await expect(banner(changed)).toBeVisible();
  await expect(page.getByRole('note').getByText(/closed on/)).toHaveCount(0);
  await expect(page.locator('#r-reports .acc__sum')).toContainText('Previous license: 3 Type A (serious), 11 Type B');
  await expect(page.locator('#r-complaints .acc__sum')).toContainText('Previous license: 37 allegations, 8 upheld');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('atria-new.png'), fullPage: true });

  await page.getByRole('link', { name: 'See the previous license’s record' }).click();
  await expect(page).toHaveURL(/\/facility\/atria-at-foster-square-foster-city-ca-license-415600980$/);
  await expect(banner(changed)).toBeVisible();
  await expect(banner('This license closed on 2 September 2026')).toBeVisible();
  await expect(page.getByRole('link', { name: 'See the new license’s record' })).toHaveAttribute(
    'href',
    '/facility/atria-at-foster-square-foster-city-ca',
  );
  await expectNoHorizontalScroll(page);
  await page.reload(); // the link's page transition would be in the picture
  await page.screenshot({ path: testInfo.outputPath('atria-old.png'), fullPage: true });
});
