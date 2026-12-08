import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';

// Made-up values. The script only writes a file; nothing here connects anywhere.
const VARS = {
  FCC_D1_PAGES_ID: '3f2b8c1e-9d47-4a60-b5e2-7c81d09fa634',
  FCC_D1_APP_ID: 'a94e07d5-18c3-4fb2-96da-e2573b60c81f',
  PUBLIC_TURNSTILE_SITE_KEY: '0x4AAAAAAAexample',
  DEPLOY_SHA: '0123456789abcdef0123456789abcdef01234567',
};

let dir: string;
let out: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fcc-deploy-'));
  out = join(dir, 'wrangler.json');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(args: string[], vars: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, ['scripts/render-wrangler-config.mjs', ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, ...vars },
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

test('renders wrangler.toml with the live databases, buckets and vars', { timeout: 30_000 }, () => {
  expect(run([out], VARS)).toMatchObject({ status: 0 });
  const config = JSON.parse(readFileSync(out, 'utf8'));

  expect(config).toMatchObject({ name: 'family-care-check', workers_dev: false, preview_urls: false });
  expect(config.d1_databases).toMatchObject([
    { binding: 'PAGES', database_name: 'fcc-pages-production', database_id: VARS.FCC_D1_PAGES_ID },
    { binding: 'DB', database_name: 'fcc-app-production', database_id: VARS.FCC_D1_APP_ID },
  ]);
  expect(config.d1_databases.map((d: { migrations_dir: string }) => resolve(dir, d.migrations_dir))).toEqual([
    resolve('migrations/pages'),
    resolve('migrations/app'),
  ]);
  expect(config.r2_buckets).toEqual([
    { binding: 'RAW', bucket_name: 'fcc-raw-production' },
    { binding: 'PRIVATE', bucket_name: 'fcc-private-production' },
  ]);
  expect(resolve(dir, config.main)).toBe(resolve('src/worker.ts'));
  expect(config.durable_objects).toEqual({ bindings: [{ name: 'MATCH_LIMIT', class_name: 'MatchLimit' }] });
  expect(config.migrations).toEqual([{ tag: 'v1', new_sqlite_classes: ['MatchLimit'] }]);
  // Exact: FAKE_EXTERNALS must be absent, and search engines stay out by default.
  expect(config.vars).toEqual({
    ENVIRONMENT: 'production',
    INDEXING: 'off',
    CACHE_VERSION: VARS.DEPLOY_SHA,
    SITE_URL: 'https://familycarecheck.com',
    PUBLIC_TURNSTILE_SITE_KEY: VARS.PUBLIC_TURNSTILE_SITE_KEY,
    PUBLIC_CF_ANALYTICS_TOKEN: '',
    PUBLIC_GOOGLE_MAPS_BROWSER_KEY: '',
  });
});

test.each([
  ['a missing id', 'FCC_D1_PAGES_ID', ''],
  ['a local id', 'FCC_D1_APP_ID', 'fcc-app-local'],
  ['an all-zero id', 'FCC_D1_APP_ID', '00000000-0000-0000-0000-000000000000'],
  ['the always-passes Turnstile key', 'PUBLIC_TURNSTILE_SITE_KEY', '1x00000000000000000000AA'],
  ['an unknown indexing mode', 'FCC_INDEXING', 'on'],
  ['a site address we do not own', 'FCC_SITE_URL', 'https://family-care-check.example.workers.dev.evil.com'],
  ['a site address without https', 'FCC_SITE_URL', 'http://family-care-check.example.workers.dev'],
  ['a site address with a bad Worker name', 'FCC_SITE_URL', 'https://-www.example.workers.dev'],
  ['a site address with a trailing slash', 'FCC_SITE_URL', 'https://familycarecheck.com/'],
])('%s stops the deploy and writes nothing', { timeout: 30_000 }, (_label, name, value) => {
  const { status, output } = run([out], { ...VARS, [name]: value });
  expect(status).toBe(1);
  expect(output).toContain(name);
  expect(existsSync(out)).toBe(false);
});

test('a workers.dev preview gets the Worker name in its address, and search engines stay out whatever FCC_INDEXING says', { timeout: 30_000 }, () => {
  const site = 'https://www.example.workers.dev';
  expect(run([out], { ...VARS, FCC_SITE_URL: site, FCC_INDEXING: 'all' })).toMatchObject({ status: 0 });
  const config = JSON.parse(readFileSync(out, 'utf8'));
  expect(config).toMatchObject({ name: 'www', workers_dev: true, preview_urls: false, vars: { SITE_URL: site, INDEXING: 'off' } });
  expect(run(['--check', out])).toMatchObject({ status: 0 });

  config.name = 'family-care-check';
  config.vars.INDEXING = 'all';
  writeFileSync(out, JSON.stringify(config));
  const { status, output } = run(['--check', out]);
  expect(status).toBe(1);
  expect(output).toContain('Worker name');
  expect(output).toContain('INDEXING');
});

test('--check refuses a build with a local database or no rate limit', { timeout: 30_000 }, () => {
  run([out], VARS);
  expect(run(['--check', out])).toMatchObject({ status: 0 });

  const config = JSON.parse(readFileSync(out, 'utf8'));
  config.d1_databases[1].database_id = 'fcc-app-local';
  delete config.durable_objects;
  delete config.migrations;
  writeFileSync(out, JSON.stringify(config));
  const { status, output } = run(['--check', out]);
  expect(status).toBe(1);
  expect(output).toContain('database DB');
  expect(output).toContain('rate limit MATCH_LIMIT');
  expect(output).toContain('migration for MatchLimit');
});
