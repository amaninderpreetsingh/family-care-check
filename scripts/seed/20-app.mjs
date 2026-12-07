// Loads fixtures/app/*.sql into the local APP database.
// Fixture rules: end each statement with a semicolon at the end of a line, and
// make it repeatable (INSERT OR REPLACE). moderation_log rows can't be replaced.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export default async function seed({ env, root }) {
  // Fixtures include made-up reviews, so only known local environments get them.
  if (env.ENVIRONMENT !== 'local' && env.ENVIRONMENT !== 'test') return;

  // Every e2e test comes from one IP address. The real limits would block the later ones.
  await env.DB.prepare(
    "UPDATE config SET value_json = json_set(value_json, '$.max', 1000) WHERE key LIKE 'limit.%.ip'",
  ).run();

  const dir = join(root, 'fixtures/app');
  if (!existsSync(dir)) return;
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const statements = readFileSync(join(dir, file), 'utf8')
      .replace(/^\s*--.*$/gm, '')
      .split(/;[ \t]*$/m)
      .filter((sql) => sql.trim());
    if (statements.length > 0) await env.DB.batch(statements.map((sql) => env.DB.prepare(sql)));
  }
}
