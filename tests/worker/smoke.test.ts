import type { APIContext } from 'astro';
import { afterEach, expect, test, vi } from 'vitest';
import { env } from '../../src/lib/env';
import { GET } from '../../src/pages/api/health';

afterEach(() => vi.restoreAllMocks());

test('runs in workerd with test settings and placeholder secrets', () => {
  expect(navigator.userAgent).toBe('Cloudflare-Workers');
  expect(env.ENVIRONMENT).toBe('test');
  expect(env.FAKE_EXTERNALS).toBe('1');
  expect(env.EMAIL_HMAC_PEPPER).toBe('local-placeholder-pepper');
});

test('D1 and R2 bindings work', async () => {
  for (const db of [env.PAGES, env.DB]) {
    expect(await db.prepare('SELECT 1 AS n').first('n')).toBe(1);
  }
  for (const bucket of [env.RAW, env.PRIVATE]) {
    await bucket.put('smoke.txt', 'hello');
    expect(await (await bucket.get('smoke.txt'))?.text()).toBe('hello');
  }
});

test('the health API answers 200 with no caching', async () => {
  const response = await GET({} as APIContext);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ ok: true, version: 'local' });
});

test('the health API answers 503 when a database is broken', async () => {
  vi.spyOn(env.DB, 'prepare').mockImplementation(() => {
    throw new Error('no database');
  });
  const response = await GET({} as APIContext);
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ ok: false });
});
