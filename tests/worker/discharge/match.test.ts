import type { APIRoute } from 'astro';
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { MAX_NAMES, type NameMatches } from '../../../src/lib/discharge/match';
import { env } from '../../../src/lib/env';
import { hashIp } from '../../../src/lib/guards/limits';
import { POST } from '../../../src/pages/api/discharge/match';

const post = async (body: string, headers: Record<string, string> = {}) =>
  (await POST({ request: new Request('https://example.org/api/discharge/match', { method: 'POST', body, headers }) } as Parameters<APIRoute>[0])) as Response;
async function match(...names: string[]): Promise<NameMatches[]> {
  const found: NameMatches[] = [];
  for (let i = 0; i < names.length; i += MAX_NAMES) {
    const response = await post(JSON.stringify({ names: names.slice(i, i + MAX_NAMES) }));
    expect(response.status).toBe(200);
    found.push(...((await response.json()) as { matches: NameMatches[] }).matches);
  }
  return found;
}
afterEach(() => {
  vi.restoreAllMocks();
});
const slugs = (found: NameMatches | undefined) => found!.candidates.map((c) => c.slug);

beforeAll(async () => {
  const facility = (slug: string, name: string, city: string, state = 'ca', kind = 'snf', status = 'open') =>
    env.PAGES.prepare(
      `INSERT INTO facility_pages (slug, facility_id, kind, scope, state, status, robots, name, city, data_changed_at, hash, card, model)
       VALUES (?1, ?1, ?5, ?6, ?4, ?7, 'index', ?2, ?3, '2026-12-03T00:00:00Z', 'h', '{}', x'00')`,
    ).bind(slug, name, city, state, kind, state === 'ca' ? 'ca_full' : 'us_cms', status);
  await env.PAGES.batch([
    facility('vista-manor', 'Vista Manor Nursing Center', 'San Jose'),
    facility('westwood', 'Westwood Post-Acute', 'San Jose'),
    facility('skyline', 'Skyline Healthcare Center', 'San Jose'),
    facility('skyline-la', 'Skyline Healthcare Center', 'Los Angeles'),
    facility('cedar', 'Cedar Health Care Center', 'Fresno'),
    facility('cedar-tx', 'Cedar Healthcare Ctr', 'Waco', 'tx'),
    facility('pine-grove', 'Pine Grove Healthcare Center', 'San Gabriel'),
    facility('pine-grove-tx', 'Pine Grove Nursing Home', 'Center', 'tx'),
    facility('oak-hill', 'Oak Hill Healthcare Center', 'San Gabriel'),
    facility('oak-hill-tx', 'Oak Hill Healthcare', 'Center', 'tx'),
    facility('elm-hill', 'Elm Hill Health Care Center', 'San Gabriel'),
    facility('elm-hill-tx', 'Elm Hill Healthcare', 'Center', 'tx'),
    facility('valley', 'Valley Nursing Center', 'Fresno'),
    facility('janies', 'Janie’s Home', 'Foster City', 'ca', 'rcfe'),
    facility('reno', 'Advanced Health Care of Reno', 'Reno', 'nv'),
    facility('closed', 'Atria at Foster Square', 'Foster City', 'ca', 'rcfe', 'closed'),
    facility('atria', 'Atria at Foster Square', 'Foster City', 'ca', 'rcfe'),
    ...['tx', 'fl', 'oh', 'ca'].map((state) => facility(`magnolia-${state}`, 'Magnolia Gardens', `Town ${state}`, state)),
    // More places share these words than one query returns.
    ...Array.from({ length: 50 }, (_, i) => facility(`sunrise-${i}`, 'Sunrise', `Town ${i}`)),
    facility('sunrise-san-mateo', 'Sunrise Villa San Mateo', 'San Mateo', 'ca', 'rcfe'),
    ...Array.from({ length: 50 }, (_, i) => facility(`village-${i}`, `Village ${i}`, 'Fresno')),
    facility('village', 'Village Health Care Center', 'Fresno'),
    facility('village-rehab', 'Village Health and Rehab', 'Modesto'),
    facility('village-ctr', 'Village Nursing Ctr', 'Lodi'),
    env.PAGES.prepare(
      "INSERT INTO places_lookup VALUES ('zip:95116', 'zip', '95116', '95116 (San Jose)', 'San Jose', 'san-jose', 'ca', 'Santa Clara', 37.35, -121.85, 'chunk', 1, 'h')",
    ),
  ]);
});

test('finds California facilities and nursing homes in other states, in the order asked', async () => {
  const found = await match('Vista Manor Nursing Ctr', 'Westwood Post Acute', 'Janies Home', 'Advanced Healthcare of Reno');
  expect(found.map((m) => [m.raw, m.sure, m.candidates[0]?.slug])).toEqual([
    ['Vista Manor Nursing Ctr', true, 'vista-manor'],
    ['Westwood Post Acute', true, 'westwood'],
    ['Janies Home', true, 'janies'],
    ['Advanced Healthcare of Reno', true, 'reno'],
  ]);
  expect(found[0]!.candidates[0]).toEqual({ slug: 'vista-manor', name: 'Vista Manor Nursing Center', city: 'San Jose', state: 'ca' });
});

test('misread and misspelled names are offered, but never as sure', async () => {
  const found = await match('Sky1ine Hlth', 'Westwod Post Acute', 'Vista Nursing Center');
  expect(slugs(found[0]).sort()).toEqual(['skyline', 'skyline-la']);
  expect(slugs(found[1])).toEqual(['westwood']);
  expect(slugs(found[2])).toEqual(['vista-manor']); // not Valley Nursing Center
  expect(found.map((m) => m.sure)).toEqual([false, false, false]);
});

test('the city or ZIP code picks between places with the same name', async () => {
  const found = await match(
    'Skyline Healthcare Center',
    'Skyline Healthcare Center Los Angeles CA',
    'Skyline Healthcare Center, 2065 Forest Ave, San Jose, CA (408) 555-0100',
    'Skyline Healthcare Center 95116',
    'Skyline Healthcare Center, Reno, NV',
    'Cedar Health Care Center', // the one in Texas spells it differently
  );
  expect(found.map((m) => m.sure)).toEqual([false, true, true, true, false, false]);
  expect(found.slice(1, 4).map((m) => slugs(m)[0])).toEqual(['skyline-la', 'skyline', 'skyline']);
});

test('a home with the full name is never hidden by one whose name and town read the same', async () => {
  const [oakHill, elmHill] = await match('Oak Hill Healthcare Center', 'Elm Hill Healthcare Center');
  expect(oakHill!.sure).toBe(false);
  expect(slugs(oakHill).sort()).toEqual(['oak-hill', 'oak-hill-tx']);
  // The California one spells it differently.
  expect(elmHill!.sure).toBe(false);
  expect(slugs(elmHill).sort()).toEqual(['elm-hill', 'elm-hill-tx']);
});

test('finds a place among many that share its words', async () => {
  const wanted = {
    'Village Health Care Center': 'village',
    'Village Healthcare Ctr': 'village',
    'Village Nursing Center': 'village-ctr',
    'Village Health and Rehab': 'village-rehab',
    'Village Health and Rehabilitation': 'village-rehab',
    'Village Health and Rehab, Modesto': 'village-rehab',
    'Village Health and Rehab, Modesto CA': 'village-rehab',
    'Village Health and Rehab, Modesto, CA': 'village-rehab',
    'Village Health and Rehab 12 Main St Modesto CA': 'village-rehab',
    'Village, 120 Fresno St, Modesto, ca': 'village-rehab', // the street isn't the city
    'Pine Grove Healthcare Center': 'pine-grove', // not the one in a town called Center
    'Sunrise Villa, San Mateo': 'sunrise-san-mateo',
    'Sunrise, San Mateo': 'sunrise-san-mateo',
    'Sunrise, San Mateo, California': 'sunrise-san-mateo',
    'Sunrise 12 Main St, San Mateo, CA': 'sunrise-san-mateo',
  };
  const found = await match(...Object.keys(wanted));
  expect(Object.fromEntries(found.map((m) => [m.raw, slugs(m)[0]]))).toEqual(wanted);
});

test('at most 3 candidates, California first, and no closed places', async () => {
  const [magnolia, atria] = await match('Magnolia Gardens', 'Atria at Foster Square');
  expect(magnolia!.candidates).toHaveLength(3);
  expect(slugs(magnolia)[0]).toBe('magnolia-ca');
  expect(magnolia!.sure).toBe(false);
  expect(slugs(atria)).toEqual(['atria']);
});

test('text that names no place gets no candidates, and a bad request gets a 400', async () => {
  const none = await match('', 'Skilled Nursing Facility List', '"* OR (', '(408) 555-0100');
  expect(none.map(slugs)).toEqual([[], [], [], []]);
  for (const body of ['', '{}', '{"names":"x"}', '{"names":[1]}', JSON.stringify({ names: Array(4).fill('Skyline') })]) {
    expect((await post(body)).status, body).toBe(400);
  }
});

test('61 calls in a minute: the last gets a 429, others still get answers, and the next minute starts again', async () => {
  const from = (ip: string) => post('{"names":[]}', { 'CF-Connecting-IP': ip });
  // One home has a whole IPv6 /64, so a new address in it doesn't start a new count.
  const burst = await Promise.all(Array.from({ length: 60 }, (_, i) => from(`2001:db8:1:2::${i + 1}`)));
  expect(burst.map((r) => r.status)).toEqual(Array(60).fill(200));
  const refused = await from('2001:db8:1:2::99');
  expect(refused.status).toBe(429);
  expect(refused.headers.get('Retry-After')).toBe('60');
  expect(await refused.json()).toEqual({ error: 'rate_limited' });
  expect((await from('203.0.113.7')).status).toBe(200);

  // The alarm at the end of the minute leaves nothing stored.
  const visitor = env.MATCH_LIMIT.getByName(await hashIp('2001:db8:1:2::1'));
  expect(await runDurableObjectAlarm(visitor)).toBe(true);
  expect(await runInDurableObject(visitor, (_, { storage }) => [...storage.kv.list()])).toEqual([]);
  expect((await from('2001:db8:1:2::1')).status).toBe(200);
});

test('a broken limiter never stops a lookup', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  const down = { take: () => Promise.reject(new Error('down')) };
  vi.spyOn(env.MATCH_LIMIT, 'getByName').mockReturnValue(down as unknown as ReturnType<typeof env.MATCH_LIMIT.getByName>);
  expect(slugs((await match('Westwood Post Acute'))[0])).toEqual(['westwood']);
  expect(logged).toHaveBeenCalledOnce();
});
