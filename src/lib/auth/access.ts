// Checks the Cloudflare Access token on /admin. Any doubt means no.
import { env } from '../env';

type Key = JsonWebKey & { kid?: string };

const RS256 = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
const KEYS_TTL = 60 * 60 * 1000;
/** An unknown key id refetches at most this often, so made-up ids can't cause a flood of fetches. */
const REFETCH_AFTER = 60 * 1000;

let cached: { issuer: string; keys: Key[]; at: number } | undefined;

async function teamKey(issuer: string, kid: string): Promise<Key | undefined> {
  const find = () => cached?.keys.find((key) => key.kid === kid);
  const age = cached?.issuer === issuer ? Date.now() - cached.at : Infinity;
  if (age < REFETCH_AFTER || (age < KEYS_TTL && find())) return find();

  const response = await fetch(`${issuer}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Access keys: HTTP ${response.status}`);
  const { keys } = (await response.json()) as { keys: Key[] };
  if (!Array.isArray(keys)) throw new Error('Access keys: not a key set');
  cached = { issuer, keys, at: Date.now() };
  return find();
}

function testKey(kid: string): Key | undefined {
  const { keys } = JSON.parse(env.ACCESS_TEST_JWKS ?? '{"keys":[]}') as { keys: Key[] };
  return keys.find((key) => key.kid === kid);
}

const decode = (part: string) =>
  Uint8Array.from(atob(part.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
const decodeJson = (part: string) => JSON.parse(new TextDecoder().decode(decode(part)));

async function verify(token: string): Promise<boolean> {
  const audience = env.CF_ACCESS_AUD;
  const team = env.CF_ACCESS_TEAM_DOMAIN?.replace(/^https:\/\/|\/+$/g, '');
  if (!audience || !team) return false;
  const issuer = `https://${team}`;

  const [head, body, signature, ...rest] = token.split('.');
  if (!head || !body || !signature || rest.length > 0) return false;
  const { alg, kid } = decodeJson(head);
  if (alg !== 'RS256' || typeof kid !== 'string') return false;

  const { iss, aud, exp, nbf } = decodeJson(body);
  const now = Date.now() / 1000;
  if (iss !== issuer || ![aud].flat().includes(audience)) return false;
  if (typeof exp !== 'number' || exp <= now) return false;
  if (nbf !== undefined && !(nbf <= now + 60)) return false;

  const jwk = env.ENVIRONMENT === 'test' ? testKey(kid) : await teamKey(issuer, kid);
  if (!jwk) return false;
  const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e }, RS256, false, ['verify']);
  return crypto.subtle.verify(RS256.name, key, decode(signature), new TextEncoder().encode(`${head}.${body}`));
}

export async function hasAccess(request: Request): Promise<boolean> {
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return false;
  // A malformed token or an unreachable key server throws.
  return verify(token).catch(() => false);
}
