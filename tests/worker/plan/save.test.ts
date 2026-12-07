import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { env } from '../../../src/lib/env';
import type { DevOutboxRow, SavedPlanRow } from '../../../src/lib/models/app';
import { deletePlan, openPlan } from '../../../src/lib/plan/saved';
import { POST } from '../../../src/pages/api/plan/save';

const MARY = 'mary.jones@example.com';
// printf mary.jones@example.com | openssl dgst -sha256 -hmac local-placeholder-pepper
const MARY_HMAC = 'ecd1ceee5ceb250cc90139895d5d506e1a608823ed536c3c89eb9f9a68b75703';
const DAY = 86_400_000;
const { FAKE_EXTERNALS, RESEND_API_KEY } = env;

const PLAN = {
  answers: {
    who: 'parent',
    where: { zip: '94404', max_miles: 5, lat: 37.5585, lng: -122.2711, county: 'San Mateo' },
    help: ['bathing', 'memory'],
    savings: '50k_250k',
  },
  done: ['counselor'],
};
// The county isn't kept: the plan page looks it up again from the ZIP code.
const KEPT = { ...PLAN, answers: { ...PLAN.answers, where: { zip: '94404', max_miles: 5, lat: null, lng: null, county: null } } };

let visitor = 0;

/** Each call comes from a new visitor. */
async function save(changes: Record<string, unknown> = {}) {
  const body = JSON.stringify({ email: MARY, plan: PLAN, 'cf-turnstile-response': 'good', ...changes });
  const request = new Request('https://evil.test/api/plan/save', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': String(new TextEncoder().encode(body).length),
      'CF-Connecting-IP': `198.51.100.${++visitor}`,
    },
    body,
  });
  const response = (await POST({ request } as Parameters<typeof POST>[0])) as Response;
  return { status: response.status, text: await response.text() };
}

const rows = async <T>(table: string) => (await env.DB.prepare(`SELECT * FROM ${table}`).all<T>()).results;

async function emailedLink() {
  const email = (await rows<DevOutboxRow>('dev_outbox')).at(-1)!;
  const [, origin, id, token] = /(http\S+)\/plan\/saved\/([\w-]+)\?t=(\w+)/.exec(email.text)!;
  return { to: email.to_email, origin, id: id!, token: token! };
}

beforeEach(async () => {
  const tables = ['rate_limits', 'saved_plans', 'users_emails', 'dev_outbox', 'budget_counters'];
  await env.DB.batch(tables.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).startsWith('https://api.resend.com/')) return new Response(null, { status: 429 });
      return Response.json({ success: JSON.parse(String(init?.body)).response === 'good' });
    }),
  );
});
afterEach(() => {
  Object.assign(env, { FAKE_EXTERNALS, RESEND_API_KEY });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('saves the plan, emails its link, and never shows or logs the address or stores the token', async () => {
  const logs = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level));
  expect(await save({ email: ' Mary.Jones@Example.com ' })).toEqual({ status: 201, text: '{"ok":true}' });

  const { to, origin, id, token } = await emailedLink();
  expect(to).toBe(MARY);
  expect(origin).toBe(new URL(env.SITE_URL).origin); // not the request's host
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  const plans = await rows<SavedPlanRow>('saved_plans');
  expect(plans).toEqual([expect.objectContaining({ id })]);
  expect(JSON.parse(plans[0]!.plan_json)).toEqual(KEPT);
  const limits = await rows('rate_limits');
  expect(limits).toContainEqual(expect.objectContaining({ bucket: 'plan_save.email', key: MARY_HMAC }));

  const stored = JSON.stringify([plans, limits, await rows('users_emails')]);
  expect(stored).not.toContain('mary.jones');
  expect(stored).not.toContain(token);
  expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toMatch(/mary\.jones/i);
});

test('a link opens only its own plan, for 180 days, until the plan is deleted', async () => {
  await save();
  const { id, token } = await emailedLink();
  await save({ plan: { answers: { who: 'me' }, done: [] } });
  const other = await emailedLink();

  expect(await openPlan(id, token)).toEqual(KEPT);
  expect(await openPlan(id, token)).toEqual(KEPT); // it works more than once
  for (const wrong of [null, '', 'f'.repeat(64), other.token]) expect(await openPlan(id, wrong), String(wrong)).toBeNull();

  const plan = (await rows<SavedPlanRow>('saved_plans')).find((row) => row.id === id)!;
  const created = Date.parse(plan.created_at);
  expect(await openPlan(id, token, new Date(created + 180 * DAY - 60_000))).toEqual(KEPT);
  expect(await openPlan(id, token, new Date(created + 180 * DAY + 60_000))).toBeNull();

  expect(await deletePlan(id, other.token)).toBe(false);
  expect(await deletePlan(id, token)).toBe(true);
  expect(await openPlan(id, token)).toBeNull();
  expect(await openPlan(other.id, other.token)).toEqual({ answers: { who: 'me' }, done: [] });
});

test('a bot, a bad address, a bad plan or a used-up email cap saves and sends nothing', async () => {
  expect(await save({ 'cf-turnstile-response': 'bad' })).toMatchObject({ status: 403 });
  expect(await save({ email: 'mary@' })).toMatchObject({ status: 400 });
  // Anyone can send a plan to any address, so it can't carry their own words.
  for (const answers of [{}, { who: 'Call 555-0100' }, { where: { zip: 'Call me', max_miles: 5 } }]) {
    expect(await save({ plan: { answers, done: [] } }), JSON.stringify(answers)).toMatchObject({ status: 400 });
  }
  await env.DB.prepare("INSERT INTO budget_counters (day, feature, count) VALUES (?, 'emails', 1000)")
    .bind(new Date().toISOString().slice(0, 10))
    .run();
  expect(await save()).toEqual({ status: 503, text: expect.stringContaining('We can’t send emails right now. Please try again tomorrow.') });
  for (const table of ['saved_plans', 'users_emails', 'dev_outbox']) expect(await rows(table), table).toEqual([]);
});

test('one address gets at most 3 links a day', async () => {
  for (const status of [201, 201, 201, 429]) expect((await save()).status).toBe(status);
  expect(await rows('saved_plans')).toHaveLength(3);
});

test('a plan is not kept when its email was not sent, and the error never has the address', async () => {
  Object.assign(env, { FAKE_EXTERNALS: undefined, RESEND_API_KEY: 'local-placeholder' });
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const reply = await save();
  expect(reply.status).toBe(502);
  expect(log).toHaveBeenCalled();
  expect(reply.text + JSON.stringify(log.mock.calls)).not.toContain('mary.jones');
  expect(await rows('saved_plans')).toEqual([]);
});
