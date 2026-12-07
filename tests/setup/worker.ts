// Applies migrations/pages and migrations/app before each worker test file.
import { applyD1Migrations, type D1Migration } from 'cloudflare:test';
import { env } from '../../src/lib/env';

const { TEST_MIGRATIONS } = env as unknown as {
  TEST_MIGRATIONS: { pages: D1Migration[]; app: D1Migration[] };
};

await applyD1Migrations(env.PAGES, TEST_MIGRATIONS.pages);
await applyD1Migrations(env.DB, TEST_MIGRATIONS.app);
