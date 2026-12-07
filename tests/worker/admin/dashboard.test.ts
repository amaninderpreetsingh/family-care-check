import type { APIContext } from 'astro';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getCosts } from '../../../src/lib/admin/costs';
import { missedChecks, staleness } from '../../../src/lib/admin/freshness';
import { purgePages } from '../../../src/lib/admin/purge';
import { env } from '../../../src/lib/env';
import type { SourceFreshness } from '../../../src/lib/models/pages';
import { POST } from '../../../src/pages/admin/api/caps';

const { FAKE_EXTERNALS, CF_ZONE_ID, CF_PURGE_TOKEN } = env;

async function post(fields: Record<string, string>) {
  const request = new Request('https://example.test/admin/api/caps', { method: 'POST', body: new URLSearchParams(fields) });
  const redirect = (location: string, status: number) => new Response(null, { status, headers: { Location: location } });
  const response = await POST({ request, redirect } as unknown as APIContext);
  return response.headers.get('Location') ?? response.status;
}
const bills = async (now?: Date) => (await getCosts(now)).find((c) => c.feature === 'bills');
const logged = async () =>
  (await env.DB.prepare('SELECT actor, object_type, object_id, action, details_json FROM moderation_log').all()).results;

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM budget_counters'),
    env.DB.prepare("UPDATE config SET value_json = '100' WHERE key = 'cap.bills'"),
  ]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(env, { FAKE_EXTERNALS, CF_ZONE_ID, CF_PURGE_TOKEN });
});

test('a bad cap changes nothing, and a good one is saved with one moderation_log row', async () => {
  for (const cap of ['', '-1', '1.5', '1e3', '10001']) {
    expect(await post({ feature: 'bills', cap })).toBe('/admin?invalid=bills#caps');
  }
  expect(await post({ feature: 'spike', cap: '5' })).toBe(400);
  expect((await bills())?.cap).toBe(100);
  expect(await logged()).toEqual([]);

  expect(await post({ feature: 'bills', cap: '0' })).toBe('/admin?saved=bills#caps');
  expect((await bills())?.cap).toBe(0);
  expect(await logged()).toEqual([
    { actor: 'owner', object_type: 'config', object_id: 'cap.bills', action: 'cap_changed', details_json: '{"from":100,"to":0}' },
  ]);
});

test('a cap is not changed when the log row cannot be written', async () => {
  await env.DB.prepare(
    "CREATE TRIGGER log_down BEFORE INSERT ON moderation_log BEGIN SELECT RAISE(ABORT, 'log down'); END",
  ).run();
  try {
    await expect(post({ feature: 'bills', cap: '7' })).rejects.toThrow('log down');
  } finally {
    await env.DB.prepare('DROP TRIGGER log_down').run();
  }
  expect((await bills())?.cap).toBe(100);
});

test('costs cover today and the last 30 UTC days', async () => {
  const add = env.DB.prepare("INSERT INTO budget_counters (day, feature, count, cost_micro_usd) VALUES (?, 'bills', ?, ?)");
  await env.DB.batch([
    add.bind('2026-12-07', 3, 30_000),
    add.bind('2026-11-08', 10, 100_000),
    add.bind('2026-11-07', 500, 9_000_000),
  ]);
  expect(await bills(new Date('2026-12-07T12:00:00Z'))).toEqual({
    feature: 'bills',
    cap: 100,
    today: { count: 3, microUsd: 30_000 },
    month: { count: 13, microUsd: 130_000 },
  });
});

test('a source past its window is late, even if the jobs that set its status have stopped', () => {
  const now = Date.parse('2026-12-20T12:00:00Z');
  const source = (over: Partial<SourceFreshness>): SourceFreshness => ({
    source: 'cdss',
    name: 'CDSS',
    url: 'https://example.test',
    expected_days: 7,
    as_of: null,
    last_success_at: '2026-12-18T12:00:00Z',
    last_checked_at: '2026-12-20T10:30:00Z',
    status: 'ok',
    note: null,
    ...over,
  });
  expect(staleness(source({}), now)).toEqual({ ok: true, text: 'On time.' });
  const stopped = source({ last_success_at: '2026-12-03T12:00:00Z', last_checked_at: '2026-12-03T12:00:00Z' });
  expect(staleness(stopped, now)).toEqual({ ok: false, text: 'Late by 10 days.' });
  expect(missedChecks([stopped, stopped], now)).toEqual({ days: 17, names: [] });
  // One source the daily check skips doesn't hide behind the others.
  expect(missedChecks([source({}), { ...stopped, name: 'CMS' }], now)).toEqual({ days: 17, names: ['CMS'] });
  expect(missedChecks([source({})], now)).toBeNull();
  // Fetched on time, but the file has stopped changing: late since its content changed, not since the fetch.
  expect(staleness(source({ status: 'late', note: 'No new data since 2026-12-01.' }), now)).toEqual({
    ok: false,
    text: 'Late by 12 days. No new data since 2026-12-01.',
  });
});

test('a purge sends the cache-key URLs, and says when it is not set up or fails', async () => {
  const cloudflare = vi.fn<typeof fetch>(async () => Response.json({ success: true }));
  vi.stubGlobal('fetch', cloudflare);
  Object.assign(env, { FAKE_EXTERNALS: undefined, CF_ZONE_ID: '', CF_PURGE_TOKEN: 'token' });
  expect(await purgePages(['/facility/a'])).toBe('not configured');
  expect(cloudflare).not.toHaveBeenCalled();

  env.CF_ZONE_ID = 'zone';
  expect(await purgePages(['/facility/a', '/facility/a'])).toBe('purged');
  const [url, init] = cloudflare.mock.calls[0]!;
  expect(url).toBe('https://api.cloudflare.com/client/v4/zones/zone/purge_cache');
  expect(JSON.parse(String(init?.body))).toEqual({ files: ['http://127.0.0.1:4321/facility/a?fcc-version=local'] });

  cloudflare.mockResolvedValueOnce(Response.json({ success: false }, { status: 403 }));
  expect(await purgePages(['/facility/a'])).toBe('failed');
});
