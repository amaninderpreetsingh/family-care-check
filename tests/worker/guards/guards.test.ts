import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { env } from '../../../src/lib/env';
import { type GuardOptions, guardRequest, hashIp, recordCost, reserveBudget } from '../../../src/lib/guards/limits';

const NOON = new Date('2026-12-06T12:00:00.000Z');
const IP = '203.0.113.9';
const turnstile = vi.fn<typeof fetch>();

const request = (ip = IP) => new Request('https://example.test/api', { method: 'POST', headers: { 'CF-Connecting-IP': ip } });
const share = (emailHmac: string, facilityId = 'f1'): GuardOptions => ({ feature: 'share', token: 'good', emailHmac, facilityId });
const setConfig = (key: string, value: unknown) =>
  env.DB.prepare('UPDATE config SET value_json = ? WHERE key = ?').bind(JSON.stringify(value), key).run();

/** An endpoint with a paid call behind the guard. */
const paidApi = vi.fn();
async function discharge(ip: string, token: unknown = 'good', now = NOON) {
  const verdict = await guardRequest(request(ip), { feature: 'discharge', token }, now);
  if (verdict.ok) paidApi();
  return verdict;
}

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare('DELETE FROM rate_limits'), env.DB.prepare('DELETE FROM budget_counters')]);
  paidApi.mockReset();
  turnstile.mockReset();
  turnstile.mockImplementation(async (_url, init) => {
    const { response } = JSON.parse(String(init?.body));
    return Response.json({ success: response === 'good' });
  });
  vi.stubGlobal('fetch', turnstile);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

test('a missing, rejected or uncheckable Turnstile token is denied and uses up nothing', async () => {
  const denied = { ok: false, reason: 'turnstile', status: 403 };
  expect(await discharge(IP, '')).toEqual(denied);
  expect(turnstile).not.toHaveBeenCalled();
  expect(await discharge(IP, 'bad')).toEqual(denied);
  turnstile.mockRejectedValueOnce(new Error('network down'));
  expect(await discharge(IP)).toEqual(denied);
  turnstile.mockResolvedValueOnce(Response.json({ success: true }, { status: 500 }));
  expect(await discharge(IP)).toEqual(denied);

  expect(paidApi).not.toHaveBeenCalled();
  expect(await env.DB.prepare('SELECT count(*) AS n FROM rate_limits').first('n')).toBe(0);
  expect(await env.DB.prepare('SELECT count(*) AS n FROM budget_counters').first('n')).toBe(0);
});

test('the sixth discharge read in an hour is denied before the paid call, and the next hour is open', async () => {
  for (let i = 0; i < 5; i++) expect(await discharge(IP)).toEqual({ ok: true });
  expect(await discharge(IP)).toEqual({ ok: false, reason: 'rate_limited', status: 429, key: 'ip' });
  expect(paidApi).toHaveBeenCalledTimes(5);
  expect(await discharge('203.0.113.10')).toEqual({ ok: true });
  expect(await discharge(IP, 'good', new Date('2026-12-06T13:00:00.000Z'))).toEqual({ ok: true });
});

test('share limits also apply per email, and per facility for confirmed reviews only', async () => {
  await setConfig('limit.share.facility', { max: 2, per: 'day' });
  const from = (n: number, options: GuardOptions) => guardRequest(request(`198.51.100.${n}`), options, NOON);
  const review = (id: string, verifiedAt: string | null) =>
    env.DB.prepare(
      `INSERT INTO reviews (submission_id, facility_id, facility_slug, relationship, body, verified_at)
       VALUES (?, 'f1', 'f1', 'other', 'x', ?)`,
    ).bind(id, verifiedAt);
  for (let i = 0; i < 3; i++) expect(await from(i, share('email-a'))).toEqual({ ok: true });
  expect(await from(3, share('email-a'))).toMatchObject({ reason: 'rate_limited', key: 'email' });

  // Three unconfirmed, one from yesterday and one from today: only the last counts.
  await env.DB.batch([
    ...['p1', 'p2', 'p3'].map((id) => review(id, null)),
    review('yesterday', '2026-12-05T23:59:59.999Z'),
    review('today-1', '2026-12-06T00:00:00.000Z'),
  ]);
  expect(await from(4, share('email-b'))).toEqual({ ok: true });
  await review('today-2', '2026-12-06T11:00:00.000Z').run();
  expect(await from(5, share('email-c'))).toMatchObject({ reason: 'rate_limited', key: 'facility' });
  expect(await from(6, share('email-d', 'f2'))).toEqual({ ok: true });
});

test('requests at the same moment cannot pass the daily cap, and a cap of 0 turns the feature off', async () => {
  await setConfig('cap.discharge', 3);
  const verdicts = await Promise.all(Array.from({ length: 8 }, (_, i) => discharge(`198.51.100.${i}`)));
  expect(verdicts.filter((v) => v.ok)).toHaveLength(3);
  expect(verdicts.filter((v) => !v.ok)).toEqual(Array(5).fill({ ok: false, reason: 'over_budget', status: 503 }));
  expect(paidApi).toHaveBeenCalledTimes(3);

  await recordCost('discharge', 17_000, NOON);
  expect(await env.DB.prepare('SELECT day, count, cost_micro_usd FROM budget_counters').first()).toEqual({
    day: '2026-12-06',
    count: 3,
    cost_micro_usd: 17_000,
  });
  await setConfig('cap.bills', 0);
  expect(await reserveBudget('bills', NOON)).toMatchObject({ ok: false, reason: 'over_budget' });
});

test('only a daily-salted hash of the IP is stored, and expired hashes are deleted', async () => {
  // printf 203.0.113.9 | openssl dgst -sha256 -hmac 'local-placeholder-salt2026-12-06'
  const expected = '71f27535d57b4e92a59a4d0798bcda67e649a83253103bc7127be722b1afcc5a';
  await guardRequest(request(), share('email-a'), NOON);
  const { results } = await env.DB.prepare('SELECT * FROM rate_limits').all();
  expect(results).toContainEqual(expect.objectContaining({ bucket: 'share.ip', key: expected }));
  expect(JSON.stringify(results)).not.toContain(IP);

  const tomorrow = new Date('2026-12-07T12:00:00.000Z');
  expect(await hashIp(IP, tomorrow)).not.toBe(expected);
  await guardRequest(request('198.51.100.1'), share('email-b'), tomorrow);
  expect(await env.DB.prepare('SELECT count(*) AS n FROM rate_limits WHERE key = ?').bind(expected).first('n')).toBe(0);
});

test('all addresses in one IPv6 /64 count as one visitor', async () => {
  const home = await hashIp('2001:db8:0:7::1', NOON);
  expect(await hashIp('2001:0DB8:0:7:aaaa:bbbb:cccc:dddd', NOON)).toBe(home);
  expect(await hashIp('2001:db8:0:8::1', NOON)).not.toBe(home);
});
