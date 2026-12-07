import type { APIContext } from 'astro';
import { afterEach, expect, test, vi } from 'vitest';
import { env } from '../../../src/lib/env';
import { scrubText } from '../../../src/lib/observability/sentry';
import { onRequest } from '../../../src/middleware';

afterEach(() => vi.restoreAllMocks());

const TOKEN = 'tok3n'.repeat(8);

/** A POST full of personal details, to a page that fails. */
async function post(next: () => Promise<Response>) {
  Object.assign(env, { SENTRY_DSN: 'https://key@o1.ingest.sentry.io/42', FAKE_EXTERNALS: '' });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  const url = new URL(`https://familycarecheck.com/facility-reply/${TOKEN}?t=${TOKEN}`);
  const context = {
    request: new Request(url, {
      method: 'POST',
      body: 'story=My+mother+fell',
      headers: { Cookie: 'session=abc123', 'CF-Connecting-IP': '203.0.113.9' },
    }),
    url,
    routePattern: '/facility-reply/[token]',
    isPrerendered: false,
    cookies: { headers: () => [].values() },
  } as unknown as APIContext;
  const response = (await onRequest(context, next)) as Response;
  return { response, fetch, log };
}

test('an unhandled error is reported without personal details, and the visitor gets the 500 page', async () => {
  const { response, fetch, log } = await post(async () => {
    throw new TypeError(`No mail to jane.doe@example.com from 203.0.113.9 at https://x.test/a?t=${TOKEN}`);
  });

  // Astro fills a 500 that has no body with the 500 page, and keeps these headers.
  expect(response.status).toBe(500);
  expect(response.body).toBeNull();
  expect(response.headers.get('cache-control')).toBe('no-store');

  expect(fetch).toHaveBeenCalledOnce();
  const [endpoint, init] = fetch.mock.calls[0]!;
  expect(String(endpoint)).toBe('https://o1.ingest.sentry.io/api/42/envelope/');
  const envelope = String(init?.body);
  const event = JSON.parse(envelope.split('\n')[2]!);
  expect(event.transaction).toBe('POST /facility-reply/[token]');
  expect(event.exception.values[0]).toMatchObject({
    type: 'TypeError',
    value: 'No mail to [email] from [ip] at https://x.test/a?[query]',
  });
  expect(event.exception.values[0].stacktrace.frames.length).toBeGreaterThan(0);
  for (const secret of ['jane.doe', '203.0.113.9', TOKEN, 'mother', 'abc123']) {
    expect(envelope, secret).not.toContain(secret);
    expect(JSON.stringify(log.mock.calls), secret).not.toContain(secret);
  }
});

test('an error halfway through a streamed page is caught too', async () => {
  const { response, fetch } = await post(async () => {
    const body = new ReadableStream({
      pull(controller) {
        controller.error(new Error('render failed'));
      },
    });
    return new Response(body, { headers: { 'Content-Type': 'text/html' } });
  });
  expect(response.status).toBe(500);
  expect(fetch).toHaveBeenCalledOnce();
});

test('error text is scrubbed of quoted input, encoded emails, IPv6 addresses and tokens', () => {
  expect(scrubText(`Unexpected token 'j', "{"name":"Jane"... is not valid JSON`)).toBe(`Unexpected token 'j', "[text]"`);
  expect(scrubText('bad jane%40example.com')).toBe('bad [email]');
  expect(scrubText('from 2001:db8::8a2e:370:7334 now')).toBe('from [ip] now');
  expect(scrubText(`token ${TOKEN} used`)).toBe('token [token] used');
  // Cutting a long message must not leave half an address that no longer looks like one.
  expect(scrubText(`${'x '.repeat(496)}jane.doe@example.com`)).not.toContain('jane');
  expect(scrubText('D1_ERROR: no such table: facility_pages: SQLITE_ERROR')).toBe(
    'D1_ERROR: no such table: facility_pages: SQLITE_ERROR',
  );
});
