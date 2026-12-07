import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { assertNoProd, findProdEnv } from '../setup/prod-guard';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fcc-guard-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('environment variables', () => {
  test.each([
    ['ENVIRONMENT', 'production'],
    ['BASE_URL', 'https://PROD.example.com'],
    ['PROD_TOKEN', 'x'],
    ['FCC_WORKDB_PATH', '/x/fcc-production.sqlite'],
  ])('%s=%s aborts', (name, value) => {
    expect(() => assertNoProd({ [name]: value }, root)).toThrow(`PROD GUARD`);
  });

  test('the message names the variable but never its value', () => {
    expect(findProdEnv({ API_KEY: 'prod-abc123' })).toEqual(['environment variable API_KEY']);
  });

  test('local values and machine paths pass', () => {
    expect(() =>
      assertNoProd(
        { FCC_D1_NAME: 'fcc-app-local', PWD: '/code/product-site', GITHUB_HEAD_REF: 'product-card' },
        root,
      ),
    ).not.toThrow();
  });
});

describe('config files', () => {
  test.each([
    ['wrangler.toml', 'database_name = "fcc-pages-production"'],
    ['.dev.vars', 'SITE_URL=https://production.example.com'],
  ])('%s with %s aborts', (file, line) => {
    writeFileSync(join(root, file), `# a production comment\n${line}\n`);
    expect(() => assertNoProd({}, root)).toThrow(new RegExp(`production: ${file}:2$`));
  });
});

describe('the real runners stop before any test', () => {
  const run = (args: string[]) => {
    const result = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      env: { ...process.env, FCC_D1_NAME: 'fcc-app-production' },
    });
    return { status: result.status, output: result.stdout + result.stderr };
  };

  test.each([
    ['vitest', ['node_modules/vitest/vitest.mjs', 'run', 'tests/unit/smoke.test.ts']],
    ['playwright', ['node_modules/@playwright/test/cli.js', 'test', 'e2e/smoke.spec.ts']],
  ])('%s', { timeout: 60_000 }, (_name, args) => {
    const { status, output } = run(args);
    expect(output).toContain('production: environment variable FCC_D1_NAME');
    expect(status).not.toBe(0);
    expect(output).not.toMatch(/\d+ passed/);
  });
});
