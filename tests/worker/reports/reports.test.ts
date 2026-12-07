import type { APIContext, APIRoute } from 'astro';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { env } from '../../../src/lib/env';
import { POST as corrections } from '../../../src/pages/api/corrections';
import { POST as reports } from '../../../src/pages/api/reports';

const correction = { facility: 'oak-home', field: 'contact', claim: 'The phone number is old.' };
const itemReport = { facility: 'oak-home', object_type: 'ai_item', object_id: 'i1-F689&G', reason: 'summary_wrong' };
const reviewReport = (facility: string, id: number) => ({ facility, object_type: 'review', object_id: String(id), reason: 'names' });

async function send(route: APIRoute, body: object, token = 'good') {
  const request = new Request('https://example.test/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9' },
    body: JSON.stringify({ ...body, 'cf-turnstile-response': token }),
  });
  const response = (await route({ request } as APIContext)) as Response;
  return { status: response.status, body: await response.json() };
}
const rows = async (table: 'reports' | 'correction_requests' | 'users_emails') =>
  (await env.DB.prepare(`SELECT * FROM ${table} ORDER BY id`).all()).results;

beforeAll(async () => {
  const page = env.PAGES.prepare(
    `INSERT INTO facility_pages (slug, facility_id, kind, scope, state, status, robots, name, city, data_changed_at, hash, card, model)
     VALUES (?1, ?2, 'rcfe', 'ca_full', 'ca', 'open', 'index', ?1, 'Foster City', '2026-12-03T00:00:00Z', 'h', ?3, x'00')`,
  );
  await env.PAGES.batch([
    page.bind('oak-home', 'f-oak', JSON.stringify({ capacity: 38 })),
    page.bind('tiny-home', 'f-tiny', JSON.stringify({ capacity: 6 })),
  ]);
  const review = env.DB.prepare(
    `INSERT INTO reviews (id, submission_id, facility_id, facility_slug, relationship, body, status, published_at)
     VALUES (?1, 's' || ?1, ?2, 'x', 'resident', 'Text', ?3, '2026-12-01T00:00:00.000Z')`,
  );
  await env.DB.batch([review.bind(1, 'f-oak', 'published'), review.bind(2, 'f-oak', 'held_checks'), review.bind(3, 'f-tiny', 'published')]);
});

beforeEach(async () => {
  const tables = ['rate_limits', 'reports', 'correction_requests', 'users_emails'];
  await env.DB.batch(tables.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) =>
    Response.json({ success: JSON.parse(String(init.body)).response === 'good' }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

test('a correction request is stored, with the email address only in encrypted form', async () => {
  const sent = { ...correction, from_facility: true, evidence_url: 'https://example.org/license', email: ' Ann@Example.org ' };
  expect((await send(corrections, sent)).status).toBe(201);
  const [person] = await rows('users_emails');
  expect(await rows('correction_requests')).toMatchObject([
    {
      facility_id: 'f-oak', facility_slug: 'oak-home', requester: 'facility', email_id: person!.id, field: 'contact',
      claim: 'The phone number is old.', evidence_url: 'https://example.org/license', status: 'open', public_note: null,
    },
  ]);
  expect(JSON.stringify([await rows('correction_requests'), person]).toLowerCase()).not.toContain('ann@');

  expect((await send(corrections, { ...correction, evidence_url: '', email: '' })).status).toBe(201);
  expect((await rows('correction_requests'))[1]).toMatchObject({ requester: 'user', email_id: null, evidence_url: null });
});

test('an error report and a review report are stored', async () => {
  expect((await send(reports, itemReport)).status).toBe(201);
  expect((await send(reports, { ...reviewReport('oak-home', 1), details: 'Names my nurse' })).status).toBe(201);
  expect(await rows('reports')).toMatchObject([
    { facility_id: 'f-oak', object_type: 'ai_item', object_id: 'i1-F689&G', reporter: 'user', reason: 'summary_wrong', details: null, status: 'open' },
    { facility_id: 'f-oak', object_type: 'review', object_id: '1', reason: 'names', details: 'Names my nurse', status: 'open' },
  ]);
});

test('a script link, a bad email, a made-up reason or an unexplained "other" is refused and names the field', async () => {
  const invalid = (...fields: string[]) => ({ status: 400, body: { error: 'invalid', fields } });
  expect(await send(corrections, { ...correction, evidence_url: 'javascript:alert(1)', email: 'ann' })).toEqual(invalid('evidence_url', 'email'));
  expect(await send(reports, { ...reviewReport('oak-home', 1), reason: 'negative' })).toEqual(invalid('reason'));
  expect(await send(reports, { ...itemReport, reason: 'other', details: ' ' })).toEqual(invalid('details'));
});

test('a held review and a small home’s hidden review get the same answer as one that doesn’t exist', async () => {
  for (const report of [reviewReport('oak-home', 2), reviewReport('tiny-home', 3), reviewReport('tiny-home', 999), reviewReport('no-such-home', 1)]) {
    expect(await send(reports, report)).toEqual({ status: 404, body: { error: 'not_found' } });
  }
  expect(await rows('reports')).toEqual([]);
});

// Last, because it lowers the limits.
test('a failed Turnstile check or a reached limit stores nothing', async () => {
  await env.DB.prepare(`UPDATE config SET value_json = '{"max":1,"per":"day"}' WHERE key IN ('limit.corrections.ip', 'limit.reports.ip')`).run();
  for (const [route, body, table] of [[corrections, correction, 'correction_requests'], [reports, itemReport, 'reports']] as const) {
    expect(await send(route, body, 'bad')).toEqual({ status: 403, body: { error: 'turnstile' } });
    expect(await rows(table)).toHaveLength(0);
    expect((await send(route, body)).status).toBe(201);
    expect(await send(route, body)).toEqual({ status: 429, body: { error: 'rate_limited' } });
    expect(await rows(table)).toHaveLength(1);
  }
});
