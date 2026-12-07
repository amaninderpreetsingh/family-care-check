import type { APIContext } from 'astro';
import { beforeEach, expect, test } from 'vitest';
import { listUploads } from '../../../src/lib/admin/uploads';
import { env } from '../../../src/lib/env';
import { PUT } from '../../../src/pages/admin/api/upload';

// The hashes are from shasum -a 256.
const CSV = 'FACID,CCN\n';
const CSV_SHA = '41b4ebfe2d3834c96fbf2eff66af5281d84f159c5952b2a409c7f707c336c022';
const XLSX = 'PK-excel';
const XLSX_SHA = '2a748641eb673caef2f06b52ff6ee70824201578605cc73aa9bf22502d546633';

async function upload(source: string, name: string, body: string, sha256: string, size = body.length) {
  const request = new Request(`https://example.test/admin/api/upload?${new URLSearchParams({ source, name, sha256 })}`, {
    method: 'PUT',
    headers: { 'Content-Length': String(size) },
    body,
  });
  const response = await PUT({ request } as unknown as APIContext);
  return { status: response.status, ...((await response.json()) as { error?: string }) };
}
const stored = async () => (await env.RAW.list({ prefix: 'uploads/' })).objects.map(({ key }) => key);

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM uploads').run();
  for (const key of await stored()) await env.RAW.delete(key);
});

test.each([
  ['hcai', 'LTC 2025.XLSX', XLSX, XLSX_SHA, 'xlsx'],
  ['dhcs', 'alw.csv', CSV, CSV_SHA, 'csv'],
  ['cdph_listing', 'listing.csv', CSV, CSV_SHA, 'csv'],
])('a %s file is stored under its hash and listed as waiting', async (source, name, body, sha256, ext) => {
  expect(await upload(source, name, body, sha256)).toEqual({ status: 200 });
  const key = `uploads/${source}/${new Date().toISOString().slice(0, 10)}/${sha256}.${ext}`;
  expect(await (await env.RAW.get(key))?.text()).toBe(body);
  expect(await listUploads()).toMatchObject([
    { source, r2_key: key, filename: name, sha256, size_bytes: body.length, status: 'uploaded', error: null },
  ]);
});

test('a refused file that is uploaded again waits again, without a second row', async () => {
  await upload('dhcs', 'alw.csv', CSV, CSV_SHA);
  await env.DB.prepare("UPDATE uploads SET status = 'failed', error = 'no City column', processed_at = uploaded_at").run();
  await upload('dhcs', 'alw.csv', CSV, CSV_SHA);
  const uploads = await listUploads();
  expect(uploads).toHaveLength(1);
  expect(uploads[0]).toMatchObject({ status: 'uploaded', error: null, processed_at: null });
});

test('a wrong source, type, content, hash or size is refused and nothing is kept', async () => {
  expect(await upload('toString', 'a.csv', CSV, CSV_SHA)).toMatchObject({ status: 400 });
  expect(await upload('cdph_listing', 'a.xlsx', XLSX, XLSX_SHA)).toMatchObject({ error: expect.stringContaining('must be .csv') });
  expect(await upload('dhcs', 'a.csv', XLSX, XLSX_SHA)).toMatchObject({ error: expect.stringContaining('something else') });
  expect(await upload('dhcs', 'a.csv', CSV, '../../x')).toMatchObject({ status: 400 });
  expect(await upload('dhcs', 'a.csv', CSV, CSV_SHA, 95_000_001)).toMatchObject({ error: 'The file is over 95 MB.' });
  // Damaged on the way. R2 compares the hash itself.
  await expect(upload('dhcs', 'a.csv', CSV, XLSX_SHA)).rejects.toThrow();
  expect(await stored()).toEqual([]);
  expect(await listUploads()).toEqual([]);
});
