// Do the live pages fit Workers Free? Runbook: docs/runbooks/soft-launch.md
//   node scripts/cpu-probe.mjs [--visits 2000]     visits: how many a day to plan for
//   node scripts/cpu-probe.mjs --facilities        only 20 facility pages, for the first day with data
//
// Sends 200 GET requests, some cached and some not, and reads each one's CPU time from `wrangler tail`.
// Needs `wrangler login`. The tail is filtered to this script's own requests, so it shows no visitors.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { get, locs, SITE } from './prod-smoke.mjs';

const MAX_CPU_MS = 10;
const MAX_REQUESTS = 80_000; // a day. The free plan stops at 100,000.
const SEARCHES = 2;
/** The other Worker requests in a visit: 3 facility pages, 5 place lookups while typing, 2 more pages. */
const OTHERS = 10;

const root = fileURLToPath(new URL('..', import.meta.url));
const WRANGLER = [`${root}node_modules/.bin/wrangler`, 'tail', 'family-care-check', '--format', 'json'];

/** The heaviest pages, each [uncached, cached] times. With 40 + 40 facility pages that makes 200. */
const ROUTES = {
  '/places/ca': [20, 10],
  '/places/tx': [20, 10],
  '/search?q=90011': [20, 10], // a Los Angeles ZIP code
  '/sitemaps/rcfe-1.xml': [10, 5],
  '/sitemaps/guides.xml': [5, 0],
  '/data/index/ca-los-angeles.json': [5, 5],
};

const sample = (list, n) =>
  list.map((value) => ({ value, at: Math.random() })).sort((a, b) => a.at - b.at).slice(0, n).map(({ value }) => value);

/** Facility pages (`homes`) ignore the query, so only one nobody opened lately is uncached. */
export function plan(homes, run, routes = ROUTES) {
  const requests = [...homes, ...homes].map((path) => ({ route: '/facility/*', path }));
  for (const [route, [uncached, cached]] of Object.entries(routes)) {
    const request = (_, n) => ({ route, path: `${route}${route.includes('?') ? '&' : '?'}probe=${run}-${n}` });
    requests.push(...Array.from({ length: uncached }, request), ...Array.from({ length: cached }, request));
  }
  return requests;
}

/** The events from `wrangler tail --format json`, each printed on one line or over several. */
export async function* readEvents(lines) {
  let text = '';
  for await (const line of lines) {
    if (!text && !line.startsWith('{')) continue; // a warning
    const whole = !text && line.length > 1 && line.endsWith('}');
    text += `${line}\n`;
    if (!whole && line !== '}') continue;
    yield JSON.parse(text);
    text = '';
  }
}

const percentile = (values, share) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * share) - 1];

/**
 * `results`: {route, status, cache, outcome, cpu}, one per request. outcome and cpu come from the tail.
 * A request without them is a problem, never a pass.
 */
export function judge(results) {
  const problems = results
    .filter((r) => r.status !== 200 || (r.outcome && r.outcome !== 'ok'))
    .map((r) => `${r.route}: status ${r.status}, ${r.outcome ?? 'not in the log'}`);
  const unknown = results.filter((r) => !Number.isFinite(r.cpu)).length;
  if (unknown > 0) problems.push(`No CPU time for ${unknown} of ${results.length} requests. Run this again.`);
  if (!results.some((r) => r.cache === 'HIT')) problems.push('Nothing came from the cache.');

  const rows = [];
  const add = (pages, list) => {
    const cpu = list.map((r) => r.cpu).filter(Number.isFinite);
    if (cpu.length === 0) return;
    const p95 = percentile(cpu, 0.95);
    rows.push({ pages, requests: cpu.length, 'p50 ms': percentile(cpu, 0.5), 'p95 ms': p95, 'max ms': Math.max(...cpu) });
    if (p95 >= MAX_CPU_MS) problems.push(`${pages}: p95 CPU is ${p95} ms. It must be under ${MAX_CPU_MS}.`);
  };
  add('all', results);
  // Each page on its own too: the cached requests would hide one slow page.
  for (const [route, list] of Map.groupBy(results, (r) => r.route)) {
    const uncached = list.filter((r) => r.cache === 'MISS');
    if (uncached.length === 0) problems.push(`${route}: no uncached request, so its real cost is unknown.`);
    add(`${route} (uncached)`, uncached);
  }
  return { rows, problems };
}

/** `pages`: URLs in the sitemaps, as if crawlers read them all every day. */
export function project({ visits, pages, neighbors }) {
  const perSearch = 2 + neighbors; // the page, its search chunk and each neighbor chunk
  const perVisit = SEARCHES * perSearch + OTHERS;
  return { perSearch, daily: visits * perVisit + pages, maxVisits: Math.floor((MAX_REQUESTS - pages) / perVisit) };
}

/** Past the cache: yesterday's sitemap may list half the pages. */
async function read(path, run) {
  const { status, body } = await get(`${path}?probe=${run}`);
  if (status !== 200) throw new Error(`${path}: status ${status}${status === 503 ? ', probably over the CPU limit. Tell the owner' : ''}`);
  return body;
}

/** Sends the requests and adds what the tail says about each. */
async function measure(requests, run, tailCommand) {
  const [command, ...args] = [...tailCommand, '--header', `x-fcc-probe:${run}`];
  const tail = spawn(command, args, { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
  let running = true;
  const closed = new Promise((resolve) => tail.on('error', resolve).on('close', resolve)).then(() => (running = false));
  const events = new Map();
  const reading = (async () => {
    for await (const event of readEvents(createInterface({ input: tail.stdout }))) {
      events.set(event.event?.request?.headers?.['x-fcc-probe-n'], event);
    }
  })();
  reading.catch(() => {}); // awaited at the end

  const send = (path, n) => get(path, { headers: { 'x-fcc-probe': run, 'x-fcc-probe-n': String(n) } });
  async function waitUntil(done, seconds, eachSecond) {
    for (let n = 0; n < seconds && !done(); n++) {
      if (!running) throw new Error('wrangler tail stopped. Is `wrangler login` done?');
      await eachSecond?.();
      await sleep(1000);
    }
    return done();
  }

  const results = [];
  try {
    // In JSON mode wrangler doesn't say when it is connected.
    if (!(await waitUntil(() => events.size > 0, 60, () => send('/api/health', 'ready')))) {
      throw new Error('wrangler tail showed nothing for a minute.');
    }
    for (const [n, { route, path }] of requests.entries()) {
      const { status, headers } = await send(path, n);
      results.push({ route, status, cache: headers.get('x-fcc-cache') });
      await sleep(100);
    }
    await waitUntil(() => requests.every((_, n) => events.has(String(n))), 30);
  } finally {
    tail.kill('SIGINT'); // wrangler then deletes the tail
    await closed;
  }
  await reading;
  return results.map((result, n) => {
    const { outcome, cpuTime } = events.get(String(n)) ?? {};
    return { ...result, outcome, cpu: cpuTime };
  });
}

export async function main({ visits, facilities = false, tailCommand = WRANGLER }) {
  const run = randomUUID().slice(0, 8);
  const sitemaps = new Map();
  for (const url of locs(await read('/sitemap-index.xml', run))) {
    sitemaps.set(url.replace(`${SITE}/sitemaps/`, ''), locs(await read(url, run)));
  }
  const pages = [...sitemaps.values()].flat().length;
  const ofEach = facilities ? 10 : 20;
  const homes = ['rcfe-1.xml', 'snf-ca-1.xml'].flatMap((name) => sample(sitemaps.get(name) ?? [], ofEach));
  if (homes.length < 2 * ofEach) throw new Error('Not enough facility pages are published yet.');
  const chunk = facilities ? null : JSON.parse(await read('/data/index/ca-los-angeles.json', run));

  const results = await measure(plan(homes, run, facilities ? {} : ROUTES), run, tailCommand);
  const { rows, problems } = judge(results);
  console.table(rows);
  console.log(`${results.filter((r) => r.cache === 'HIT').length} of ${results.length} requests came from the cache.`);
  if (chunk) {
    const { perSearch, daily, maxVisits } = project({ visits, pages, neighbors: chunk.neighbors.length });
    if (daily >= MAX_REQUESTS) problems.push(`${daily} requests a day. It must be under ${MAX_REQUESTS}.`);
    console.log(`One search is ${perSearch} requests. ${visits} visits and ${pages} crawled pages are ${daily} requests a day.`);
    console.log(`There is room for ${maxVisits} visits a day.`);
  }
  if (problems.length === 0) console.log('PASS');
  else console.error(`FAIL\n- ${problems.join('\n- ')}\nTell the owner. Next steps: "Over the free limits" in docs/runbooks/soft-launch.md`);
  return problems.length === 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({
    options: { visits: { type: 'string', default: '2000' }, facilities: { type: 'boolean', default: false } },
  });
  const visits = Number(values.visits);
  if (!Number.isInteger(visits) || visits < 1) throw new Error('--visits must be a whole number');
  if (!(await main({ visits, facilities: values.facilities }))) process.exitCode = 1;
}
