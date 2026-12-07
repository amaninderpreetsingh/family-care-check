// Worker types are declared here by hand. Loading @cloudflare/workers-types
// globally would clash with the DOM types that browser scripts need. Import
// other Worker types where used:
//   import type { D1Database } from '@cloudflare/workers-types';

/** For plain tsc, which can't read .astro files. `astro check` uses the real types. */
declare module '*.astro' {
  import type { AstroComponentFactory } from 'astro/runtime/server/index.js';

  const component: AstroComponentFactory;
  export default component;
}

declare module 'cloudflare:workers' {
  /** Use `env` from src/lib/env.ts instead. */
  export const env: unknown;
  export function waitUntil(promise: Promise<unknown>): void;
}

declare module 'cloudflare:test' {
  import type { D1Database, ExecutionContext } from '@cloudflare/workers-types';

  export interface D1Migration {
    name: string;
    queries: string[];
  }
  export function applyD1Migrations(db: D1Database, migrations: D1Migration[]): Promise<void>;
  export function createExecutionContext(): ExecutionContext;
  export function waitOnExecutionContext(ctx: ExecutionContext): Promise<void>;
}

/** The Worker's default cache (`caches.default`). */
interface CacheStorage {
  readonly default: Cache;
}

declare module 'text-readability' {
  const readability: {
    fleschKincaidGrade(text: string): number;
    fleschReadingEase(text: string): number;
    textStandard(text: string, floatOutput?: boolean): string | number;
    sentenceCount(text: string): number;
    lexiconCount(text: string, removePunctuation?: boolean): number;
  };
  export default readability;
}
