import type { APIContext } from 'astro';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { env } from '../../../src/lib/env';
import { onRequest } from '../../../src/middleware';

const TEAM = 'https://local.cloudflareaccess.invalid';
const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) };
const { ENVIRONMENT, FAKE_EXTERNALS, CF_ACCESS_AUD } = env;
let team: CryptoKeyPair;
let testPair: CryptoKeyPair;

const jwks = async (pair: CryptoKeyPair, kid: string) => ({
  keys: [{ ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid, alg: 'RS256' }],
});

const base64url = (data: string | ArrayBuffer) =>
  btoa(typeof data === 'string' ? data : String.fromCharCode(...new Uint8Array(data)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');

async function sign(pair: CryptoKeyPair, kid: string, claims: object = {}, alg = 'RS256') {
  const exp = Math.floor(Date.now() / 1000) + 60;
  const head = base64url(JSON.stringify({ alg, kid }));
  const body = base64url(JSON.stringify({ iss: TEAM, aud: ['local-access-aud'], exp, ...claims }));
  const signature = await crypto.subtle.sign(RSA.name, pair.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${base64url(signature)}`;
}

const ALLOWED = { status: 200, handlerRan: true };
const DENIED = { status: 403, handlerRan: false };

async function open(path: string, token?: string, routePattern = path) {
  const url = new URL(path, 'https://access.test');
  const handler = vi.fn(async () => new Response('secret'));
  const context = {
    request: new Request(url, { headers: token ? { 'Cf-Access-Jwt-Assertion': token } : {} }),
    url,
    routePattern,
    isPrerendered: false,
    cookies: { headers: () => [].values() },
  } as unknown as APIContext;
  const response = (await onRequest(context, handler)) as Response;
  return { status: response.status, handlerRan: handler.mock.calls.length > 0 };
}

const goLive = () => Object.assign(env, { ENVIRONMENT: 'production', FAKE_EXTERNALS: undefined });

beforeAll(async () => {
  team = (await crypto.subtle.generateKey(RSA, true, ['sign', 'verify'])) as CryptoKeyPair;
  testPair = (await crypto.subtle.generateKey(RSA, true, ['sign', 'verify'])) as CryptoKeyPair;
  env.ACCESS_TEST_JWKS = JSON.stringify(await jwks(testPair, 'e2e'));
  const teamJwks = await jwks(team, 'team');
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
    String(input) === `${TEAM}/cdn-cgi/access/certs` ? Response.json(teamJwks) : new Response(null, { status: 404 }),
  );
});
afterEach(() => void Object.assign(env, { ENVIRONMENT, FAKE_EXTERNALS, CF_ACCESS_AUD }));

test('a valid team token opens /admin, and nothing under /admin opens without one', async () => {
  goLive();
  expect(await open('/admin', await sign(team, 'team'))).toEqual(ALLOWED);
  expect(await open('/admin')).toEqual(DENIED);
  expect(await open('/admin/api/caps')).toEqual(DENIED);
  // Whatever the URL looks like, the matched route decides too.
  expect(await open('/elsewhere', undefined, '/admin/[page]')).toEqual(DENIED);
});

test('forged tokens are refused', async () => {
  goLive();
  const [head, body, signature] = (await sign(team, 'team')).split('.');
  const otherBody = (await sign(team, 'team', { email: 'x' })).split('.')[1];
  const forged = {
    'another key': await sign(testPair, 'team'),
    'changed body': `${head}.${otherBody}.${signature}`,
    'alg none': `${base64url('{"alg":"none","kid":"team"}')}.${body}.`,
    'alg HS256': await sign(team, 'team', {}, 'HS256'),
    garbage: 'not-a-token',
  };
  for (const [name, token] of Object.entries(forged)) expect(await open('/admin', token), name).toEqual(DENIED);
});

test('expired, wrong-audience and wrong-issuer tokens are refused', async () => {
  goLive();
  for (const claims of [
    { exp: Math.floor(Date.now() / 1000) - 1 },
    { exp: undefined },
    { aud: ['another-app'] },
    { iss: 'https://other.cloudflareaccess.com' },
  ]) {
    expect(await open('/admin', await sign(team, 'team', claims)), JSON.stringify(claims)).toEqual(DENIED);
  }
  // A missing setting must not match an empty claim.
  env.CF_ACCESS_AUD = '';
  expect(await open('/admin', await sign(team, 'team', { aud: [''] }))).toEqual(DENIED);
});

test('the test key works only when ENVIRONMENT is test', async () => {
  const token = await sign(testPair, 'e2e');
  expect(await open('/admin', token)).toEqual(ALLOWED);
  env.ENVIRONMENT = 'local';
  expect(await open('/admin', token)).toEqual(DENIED);
  goLive();
  expect(await open('/admin', token)).toEqual(DENIED);
});
