import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { getViteConfig } from 'astro/config';
import { defineConfig } from 'vitest/config';
import { assertNoProd } from './tests/setup/prod-guard.ts';

const path = (p: string) => fileURLToPath(new URL(p, import.meta.url));

assertNoProd(process.env, path('.'));

// Astro's Vite config, so unit tests can render .astro files with the Container
// API. configFile: false leaves out the Cloudflare adapter, which needs workerd.
const unit = await getViteConfig(
  {
    resolve: { alias: { 'cloudflare:workers': path('./tests/setup/cloudflare-workers.ts') } },
    test: { name: 'unit', environment: 'node', include: ['tests/unit/**/*.test.{ts,tsx}'] },
  } as Parameters<typeof getViteConfig>[0],
  { configFile: false, compressHTML: true, trailingSlash: 'never', devToolbar: { enabled: false } },
)({ mode: 'test', command: 'serve' });

export default defineConfig({
  test: {
    projects: [
      unit,
      {
        resolve: { alias: { 'astro:middleware': 'astro/middleware' } },
        plugins: [
          cloudflareTest({
            // The real entry, src/worker.ts, needs an Astro build. Tests only need its Durable Object.
            main: path('./src/lib/guards/match-limit.ts'),
            wrangler: { configPath: path('./wrangler.toml') },
            miniflare: {
              bindings: {
                ...parseEnv(readFileSync(path('./.dev.vars.example'), 'utf8')),
                ENVIRONMENT: 'test',
                TEST_MIGRATIONS: {
                  pages: await readD1Migrations(path('./migrations/pages')),
                  app: await readD1Migrations(path('./migrations/app')),
                },
              },
            },
          }),
        ],
        test: {
          name: 'worker',
          include: ['tests/worker/**/*.test.{ts,tsx}'],
          setupFiles: ['./tests/setup/worker.ts'],
        },
      },
    ],
  },
});
