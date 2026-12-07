import { createPrivateKey, sign } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import type { SpotCheckItem } from '../../src/lib/models/pages';
import { expectNoHorizontalScroll } from '../helpers/layout';

const D1 = '.wrangler/e2e/v3/d1/miniflare-D1DatabaseObject';
const NEW = 'atria-at-foster-square-foster-city-ca';
const OLD = `${NEW}-license-415600980`;

/** A test Access token, signed with the key the e2e server made when it started. */
function accessToken(): string {
  const key = JSON.parse(readFileSync('.wrangler/e2e/access-key.json', 'utf8'));
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = { iss: 'https://local.cloudflareaccess.invalid', aud: ['local-access-aud'], exp: Math.floor(Date.now() / 1000) + 300 };
  const body = `${part({ alg: 'RS256', kid: 'e2e' })}.${part(claims)}`;
  return `${body}.${sign('sha256', Buffer.from(body), createPrivateKey({ key, format: 'jwk' })).toString('base64url')}`;
}

/** Adds to the sample in the e2e server's database, as the spot_check job does. */
function addToSample(items: SpotCheckItem[]) {
  for (const file of readdirSync(D1).filter((name) => name.endsWith('.sqlite'))) {
    const db = new DatabaseSync(join(D1, file), { timeout: 5000 });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'spot_check_items'").get()) continue;
      const insert = db.prepare('INSERT INTO spot_check_items (id, sample_date, json) VALUES (?, ?, ?)');
      for (const item of items) insert.run(item.id, item.sample_date, JSON.stringify(item));
      return;
    } finally {
      db.close();
    }
  }
  throw new Error(`no spot_check_items in ${D1}`);
}

test('the owner reads today’s sample and unpublishes a summary, which leaves both license pages', async ({ page, request }, testInfo) => {
  // No page transition, which would blur the screenshot.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // Both projects share one database, so each hides its own item.
  const phone = testInfo.project.name === 'phone';
  const item_id = phone ? '415600980-18-1' : '415600980-18-2';
  const text = phone ? 'Hand soap was left unattended in shared bathrooms.' : 'Records didn’t show that the administrator took part when old medicines were destroyed.';
  const quote = `Test quote for ${testInfo.project.name}.`;
  const id = `${testInfo.project.name}-${Date.now()}`;
  const shared = {
    sample_date: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(),
    reason: 'sample' as const,
    source_sentences: [],
    source_url: null,
  };
  addToSample([
    {
      ...shared, id: `summary-${id}`, kind: 'summary', facility_slug: NEW, item_id, text,
      quotes: [{ text: quote, sentence_id: 's1' }], checks: [{ name: 'verbatim', passed: true }],
    },
    {
      ...shared, id: `review-${id}`, kind: 'review', facility_slug: 'devonshire-oaks-nursing-center-redwood-city-ca',
      item_id: phone ? '900001' : '900002', text: 'Review', quotes: [], checks: [],
    },
  ]);

  // An encoded path skips the page cache, which only Cloudflare's live purge clears.
  const record = async (slug: string) => {
    const response = await request.get(`/facility/${slug.replace('atria', '%61tria')}`);
    expect(response.status()).toBe(200);
    return response.text();
  };
  for (const slug of [NEW, OLD]) expect(await record(slug)).toContain(text);

  await page.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': accessToken() });
  await page.goto('/admin/spot-check');
  await expect(page.getByRole('heading', { name: /^Today: \d+ items$/ })).toBeVisible();
  const review = page.getByRole('article').filter({ hasText: phone ? 'The night nurse always called us back' : 'Weekends felt short-staffed' });
  await expect(review.getByRole('combobox')).not.toContainText('Something else');
  const summary = page.getByRole('article').filter({ hasText: quote });
  await expect(summary).toContainText(text);
  await expect(summary.getByRole('list', { name: 'Check results' })).toContainText('Quotes are word for word: passed');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('spot-check.png'), fullPage: true });

  await summary.getByRole('combobox').selectOption('It doesn’t match the original record');
  await summary.getByRole('button', { name: 'Unpublish' }).click();
  await expect(summary.getByRole('alert')).toContainText('Reason: It doesn’t match the original record.');
  await expect(summary.getByRole('button', { name: 'Unpublish' })).toHaveCount(0);
  for (const slug of [NEW, OLD]) expect(await record(slug)).not.toContain(text);

  await page.goto('/admin/spot-check?day=2020-01-01');
  await expect(page.getByRole('main')).toContainText('Nothing to check.');
});
