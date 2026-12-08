import { expect, test } from '@playwright/test';

test('a closed dialog gives focus back once, and never takes it from where you went next', async ({ page }) => {
  await page.goto('/styleguide/search');
  const opener = page.getByRole('button', { name: /^More filters/ });
  const dialog = page.getByRole('dialog', { name: 'Change place and filters' });
  await opener.press('Enter');
  await expect(dialog).toBeVisible();

  // The browser sends `close` a moment after the dialog has gone. Move on in between, as a fast Tab would.
  await page.evaluate(() => {
    const open = document.querySelector('dialog[open]')!;
    const next = document.querySelector<HTMLElement>('#results [data-dialog="dlg-score"]')!;
    const moved = new Promise<void>((resolve) => {
      new MutationObserver((_, observer) => {
        if (open.hasAttribute('open')) return;
        observer.disconnect();
        document.documentElement.dataset.testBack = document.activeElement?.id;
        next.focus();
        resolve();
      }).observe(open, { attributeFilter: ['open'] });
    });
    const closed = new Promise((resolve) => open.addEventListener('close', resolve, { once: true }));
    void Promise.all([moved, closed]).then(() => (document.documentElement.dataset.testClosed = ''));
  });
  await page.keyboard.press('Escape');
  await expect(page.locator('html[data-test-closed]')).toHaveAttribute('data-test-back', 'more-filters');
  await expect(page.locator('#results [data-dialog="dlg-score"]').first()).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(page.locator('#dlg-score')).toBeVisible();
  await expect(dialog).toBeHidden();
});
