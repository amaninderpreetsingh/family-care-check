import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

/** A test Access token, signed with the key the e2e server made when it started. */
function accessToken(): string {
  const key = JSON.parse(readFileSync('.wrangler/e2e/access-key.json', 'utf8'));
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = {
    iss: 'https://local.cloudflareaccess.invalid',
    aud: ['local-access-aud'],
    exp: Math.floor(Date.now() / 1000) + 300,
  };
  const body = `${part({ alg: 'RS256', kid: 'e2e' })}.${part(claims)}`;
  const signature = sign('sha256', Buffer.from(body), createPrivateKey({ key, format: 'jwk' }));
  return `${body}.${signature.toString('base64url')}`;
}

test('the owner uploads a state file and sees that it waits for the Mac', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': accessToken() });
  await page.goto('/admin/uploads');

  // Both projects share one database.
  const name = `alw-${testInfo.project.name}.csv`;
  const file = page.getByLabel('File, up to 95 MB');
  await page.getByLabel('What is it?').selectOption('dhcs');
  await file.setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from('PK, so not a CSV') });
  await page.getByRole('button', { name: 'Upload' }).click();
  await expect(page.getByRole('alert')).toContainText('Not uploaded. Assisted Living Waiver list (DHCS) must be .csv or .xlsx.');

  await file.setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(`Number,City\n${name},Reno\n`) });
  await page.getByRole('button', { name: 'Upload' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'File uploaded' })).toBeVisible();
  await expect(page.getByRole('row', { name: new RegExp(name) })).toContainText('Waiting for the Mac');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('uploads.png'), fullPage: true });
});
