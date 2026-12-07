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

test('the owner sees data freshness and costs, and changes a cap', async ({ page, request, baseURL }, testInfo) => {
  // No page transition, which would blur the screenshot.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect((await page.goto('/admin'))?.status()).toBe(403);

  const token = { 'Cf-Access-Jwt-Assertion': accessToken() };
  await page.setExtraHTTPHeaders(token);
  await page.goto('/admin');
  const freshness = page.getByRole('table', { name: 'Last success for each source' });
  await expect(freshness.getByRole('row', { name: /State money report/ })).toContainText(
    /3 December 2026, .+ ago.*Every 365 days.*(On time|Late by \d+ days?)\./s,
  );

  // Both projects share one database, so each changes its own cap.
  const [feature, name] = testInfo.project.name === 'phone' ? ['bills', 'Bill photo reads'] : ['discharge', 'Discharge photo reads'];
  const costs = page.getByRole('table', { name: 'Uses and cost against the caps' });
  await page.getByLabel(`${name} per day`).fill('40');
  await page.getByRole('button', { name: `Save ${name} cap` }).click();
  await expect(page.getByRole('alert')).toContainText(`${name}: 40 a day.`);
  await expect(costs.getByRole('row', { name })).toContainText(/0 of 40.*\$0\.00.*0 of 1,200.*\$0\.00/s);
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('admin.png'), fullPage: true });

  // Another website can't use the owner's sign-in to change a cap.
  const save = (origin: string, cap: string) =>
    request.post('/admin/api/caps', { headers: { ...token, Origin: origin }, form: { feature: feature!, cap }, maxRedirects: 0 });
  expect((await save('https://evil.example', '9999')).status()).toBe(403);
  expect((await save(baseURL!, '-1')).headers().location).toBe(`/admin?invalid=${feature}#caps`);
  await page.goto(`/admin?invalid=${feature}`);
  await expect(page.getByRole('alert')).toContainText('Not saved.');
  await expect(page.getByLabel(`${name} per day`)).toHaveValue('40');
});
