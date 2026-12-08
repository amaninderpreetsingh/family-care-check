// Turns the local wrangler.toml into the live config. Used by .github/workflows/deploy.yml.
//   node scripts/render-wrangler-config.mjs <out.json>      render from environment variables
//   node scripts/render-wrangler-config.mjs --check <json>  check a config, e.g. the built dist/server/wrangler.json
// Any missing or placeholder value is an error, and nothing is written.
// Keep <out.json> outside dist/, which the build empties.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { experimental_readRawConfig } from 'wrangler';

const root = fileURLToPath(new URL('..', import.meta.url));

const DATABASES = {
  PAGES: { name: 'fcc-pages-production', idVar: 'FCC_D1_PAGES_ID' },
  DB: { name: 'fcc-app-production', idVar: 'FCC_D1_APP_ID' },
};
const BUCKETS = { RAW: 'fcc-raw-production', PRIVATE: 'fcc-private-production' };

const DOMAIN = 'https://familycarecheck.com';
const siteUrl = (env) => env.FCC_SITE_URL || DOMAIN;
/** The Worker's name in https://<worker>.<account>.workers.dev, the public preview from before the domain. */
const previewWorker = (url) =>
  /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.[a-z0-9-]+\.workers\.dev$/.exec(url ?? '')?.[1];

// Every var in wrangler.toml needs a live value here, so a new local value can't
// reach the live site by accident. undefined = leave the var out.
const VARS = {
  ENVIRONMENT: () => 'production',
  INDEXING: (env) => (previewWorker(siteUrl(env)) ? 'off' : env.FCC_INDEXING || 'off'),
  CACHE_VERSION: (env) => env.DEPLOY_SHA,
  SITE_URL: siteUrl,
  FAKE_EXTERNALS: () => undefined,
  PUBLIC_TURNSTILE_SITE_KEY: (env) => env.PUBLIC_TURNSTILE_SITE_KEY,
  PUBLIC_CF_ANALYTICS_TOKEN: (env) => env.PUBLIC_CF_ANALYTICS_TOKEN || '',
  PUBLIC_GOOGLE_MAPS_BROWSER_KEY: (env) => env.PUBLIC_GOOGLE_MAPS_BROWSER_KEY || '',
};

function render(base, env, outDir) {
  const preview = previewWorker(siteUrl(env));
  const unknown = [
    ...Object.keys(base.vars).filter((name) => !Object.hasOwn(VARS, name)),
    ...base.d1_databases.map((d) => d.binding).filter((name) => !Object.hasOwn(DATABASES, name)),
    ...base.r2_buckets.map((b) => b.binding).filter((name) => !Object.hasOwn(BUCKETS, name)),
  ];
  if (unknown.length > 0) {
    throw new Error(`wrangler.toml has names with no live value in render-wrangler-config.mjs: ${unknown.join(', ')}`);
  }
  return {
    ...base,
    // Cloudflare makes the workers.dev address from the Worker's name.
    name: preview ?? base.name,
    // Wrangler reads this and migrations_dir relative to the config file.
    main: relative(outDir, join(root, base.main)),
    // One address at a time: next to the domain, workers.dev would go around its cache and rules.
    workers_dev: preview !== undefined,
    preview_urls: false,
    d1_databases: base.d1_databases.map((d) => ({
      ...d,
      database_name: DATABASES[d.binding].name,
      database_id: env[DATABASES[d.binding].idVar],
      migrations_dir: relative(outDir, join(root, d.migrations_dir)),
    })),
    r2_buckets: base.r2_buckets.map((b) => ({ ...b, bucket_name: BUCKETS[b.binding] })),
    vars: Object.fromEntries(Object.keys(base.vars).map((name) => [name, VARS[name](env)])),
  };
}

// A UUID with a normal mix of digits, so not 00000000-0000-0000-0000-000000000000.
const isRealId = (id) =>
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id ?? '') && new Set(id.replaceAll('-', '')).size > 4;

/** Lists what is wrong. Names only, never values. */
function findProblems(config) {
  const problems = [];
  const need = (ok, problem) => ok || problems.push(problem);

  const ids = Object.entries(DATABASES).map(([binding, { name, idVar }]) => {
    const db = config.d1_databases?.find((d) => d.binding === binding);
    need(db?.database_name === name, `database ${binding} is not ${name}`);
    need(isRealId(db?.database_id), `database ${binding} has no real id (${idVar})`);
    return db?.database_id;
  });
  need(new Set(ids).size === ids.length, 'FCC_D1_PAGES_ID and FCC_D1_APP_ID are the same');
  for (const [binding, name] of Object.entries(BUCKETS)) {
    need(config.r2_buckets?.find((b) => b.binding === binding)?.bucket_name === name, `bucket ${binding} is not ${name}`);
  }
  // The site works without it, so nothing else would notice that it's gone.
  need(
    config.durable_objects?.bindings?.some((b) => b.name === 'MATCH_LIMIT' && b.class_name === 'MatchLimit'),
    'rate limit MATCH_LIMIT is missing',
  );
  need(config.migrations?.some((m) => m.new_sqlite_classes?.includes('MatchLimit')), 'the migration for MatchLimit is missing');

  const vars = config.vars ?? {};
  need(vars.ENVIRONMENT === 'production', 'ENVIRONMENT is not production');
  need(vars.FAKE_EXTERNALS === undefined, 'FAKE_EXTERNALS is set');
  need(['off', 'facilities', 'all'].includes(vars.INDEXING), 'FCC_INDEXING must be off, facilities or all');
  const preview = previewWorker(vars.SITE_URL);
  need(preview || vars.SITE_URL === DOMAIN, `FCC_SITE_URL must be ${DOMAIN} or https://<worker>.<account>.workers.dev`);
  need(config.name === (preview ?? 'family-care-check'), 'the Worker name does not match FCC_SITE_URL');
  need(config.workers_dev === (preview !== undefined), 'workers_dev does not match FCC_SITE_URL');
  need(!preview || vars.INDEXING === 'off', 'INDEXING must be off on workers.dev');
  need(/^[0-9a-f]{40}$/.test(vars.CACHE_VERSION ?? ''), 'DEPLOY_SHA is not a full commit sha');
  // Live keys start with 0x. 1x, 2x and 3x are Cloudflare's public test keys.
  need(/^0x[\w-]+$/.test(vars.PUBLIC_TURNSTILE_SITE_KEY ?? ''), 'PUBLIC_TURNSTILE_SITE_KEY is not a live key');

  // Anything else still local, such as a binding type added later. `dev` and the
  // config paths are build details that never reach Cloudflare.
  const { dev: _dev, configPath: _path, userConfigPath: _userPath, ...deployed } = config;
  need(!/fcc-[\w-]*-local|127\.0\.0\.1|localhost/.test(JSON.stringify(deployed)), 'a local name or address is left in the config');
  return problems;
}

const args = process.argv.slice(2);
const check = args[0] === '--check';
const file = check ? args[1] : args[0];
if (!file) throw new Error('usage: node scripts/render-wrangler-config.mjs [--check] <file.json>');

const config = check
  ? JSON.parse(readFileSync(file, 'utf8'))
  : render(experimental_readRawConfig({ config: join(root, 'wrangler.toml') }).rawConfig, process.env, dirname(resolve(file)));

const problems = findProblems(config);
if (problems.length > 0) {
  console.error(`Not safe to deploy ${check ? file : 'with these variables'}:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
if (!check) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
}
console.log(`${check ? 'Checked' : 'Wrote'} ${file}`);
