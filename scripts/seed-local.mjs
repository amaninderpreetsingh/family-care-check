// Migrates the local D1 databases, then runs every scripts/seed/*.mjs in name order.
//   node scripts/seed-local.mjs [--persist-to .wrangler/state] [--env-file .dev.vars.example]
//
// A seed file exports:
//   export default async function seed({ env, root }) {}
// env has the local bindings (env.PAGES, env.DB, env.RAW, env.PRIVATE), vars and secrets.
// root is the repo path. Seeds run again on every start, so make them repeatable.
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { getPlatformProxy } from 'wrangler';

const root = fileURLToPath(new URL('..', import.meta.url));
const { values } = parseArgs({
  options: {
    'persist-to': { type: 'string', default: '.wrangler/state' },
    // Secrets for the seeds. Default: .dev.vars.
    'env-file': { type: 'string' },
  },
});
const persistTo = resolve(root, values['persist-to']);
const configPath = join(root, 'wrangler.toml');

for (const binding of ['PAGES', 'DB']) {
  execFileSync(
    join(root, 'node_modules/.bin/wrangler'),
    ['d1', 'migrations', 'apply', binding, '--local', '--persist-to', persistTo, '--config', configPath],
    { cwd: root, stdio: 'inherit', env: { ...process.env, CI: '1' } },
  );
}

const proxy = await getPlatformProxy({
  configPath,
  persist: { path: join(persistTo, 'v3') },
  remoteBindings: false,
  ...(values['env-file'] && { envFiles: [resolve(root, values['env-file'])] }),
});
try {
  const dir = join(root, 'scripts/seed');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort()) {
    const { default: seed } = await import(pathToFileURL(join(dir, file)).href);
    await seed({ env: proxy.env, root });
    console.log(`seeded ${file}`);
  }
} finally {
  await proxy.dispose();
}
