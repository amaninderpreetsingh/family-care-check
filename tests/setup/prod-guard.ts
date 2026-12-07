// Stops a test run before any test executes if it could touch production.
// vitest.config.ts and playwright.config.ts call assertNoProd() while loading.
// etl/conftest.py is the Python twin: keep the two ignore lists the same.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const PROD = /prod/i; // also matches "production"

// Variables that describe the machine, shell or CI runner, not something a test
// could connect to. A folder or branch called "product-x" must not stop the tests.
// Everything else is checked, so a new variable is covered by default.
const IGNORED_ENV =
  /^(_|(MAN|INFO|NODE_|PYTHON|GO|F|CD)?PATH|PWD|OLDPWD|INIT_CWD|HOME|SHELL|TMPDIR|LS_COLORS|__.*|(npm|GITHUB|RUNNER|ACTIONS|CLAUDE|CMUX|ORCH|TERM|GHOSTTY|VSCODE|XPC|SSH|HOMEBREW)_.*|CLAUDECODE|VIRTUAL_ENV.*)$/;

type Vars = Record<string, string | undefined>;

/** Names the environment variables whose name or value looks like production. Never returns values. */
export function findProdEnv(vars: Vars): string[] {
  return Object.entries(vars)
    // Empty ones are harmless, and Vitest sets an empty PROD itself.
    .filter(([name, value]) => value && !IGNORED_ENV.test(name) && (PROD.test(name) || PROD.test(value)))
    .map(([name]) => `environment variable ${name}`);
}

/** Checks binding, database and bucket names, vars and URLs: every line that isn't a comment. */
export function findProdConfig(root: string): string[] {
  const files = readdirSync(root).filter(
    (f) => /^(wrangler\..+|\.dev\.vars.*|\.env.*)$/.test(f) && statSync(join(root, f), { throwIfNoEntry: false })?.isFile(),
  );
  return files.flatMap((file) =>
    readFileSync(join(root, file), 'utf8')
      .split('\n')
      .flatMap((line, i) => (!/^\s*(#|\/\/)/.test(line) && PROD.test(line) ? [`${file}:${i + 1}`] : [])),
  );
}

export function assertNoProd(vars: Vars = process.env, root: string = process.cwd()): void {
  const found = [...findProdEnv(vars), ...findProdConfig(root)];
  if (found.length > 0) {
    throw new Error(`PROD GUARD: refusing to run tests. These look like production: ${found.join(', ')}`);
  }
}
