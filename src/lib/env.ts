// The only place that reads Worker bindings, vars and secrets (ESLint enforces it).
// Server code only: never import this from a client script or an island.
import type { D1Database, DurableObjectNamespace, R2Bucket } from '@cloudflare/workers-types';
import { env as workerEnv } from 'cloudflare:workers';
import type { MatchLimit } from './guards/match-limit';

export interface Env {
  // Bindings
  /** Published public data. Written only by the ETL. */
  PAGES: D1Database;
  /** App data: people, reviews, budgets, moderation. */
  DB: D1Database;
  RAW: R2Bucket;
  PRIVATE: R2Bucket;
  /** Calls to /api/discharge/match per visitor. */
  MATCH_LIMIT: DurableObjectNamespace<MatchLimit>;

  // Vars
  ENVIRONMENT: 'local' | 'test' | 'production';
  INDEXING: 'off' | 'facilities' | 'all';
  /** Git sha in production. Part of every cache key. */
  CACHE_VERSION: string;
  SITE_URL: string;
  /** '1' = fake outside services. Local and test only. */
  FAKE_EXTERNALS?: string;
  PUBLIC_TURNSTILE_SITE_KEY: string;
  PUBLIC_CF_ANALYTICS_TOKEN?: string;
  PUBLIC_GOOGLE_MAPS_BROWSER_KEY?: string;

  // Secrets
  TURNSTILE_SECRET_KEY: string;
  EMAIL_HMAC_PEPPER: string;
  /** 32 bytes, base64. */
  EMAIL_ENC_KEY: string;
  IP_SALT_SECRET: string;
  CF_ACCESS_AUD: string;
  CF_ACCESS_TEAM_DOMAIN: string;
  RESEND_API_KEY?: string;
  SENTRY_DSN?: string;
  /** Admin pages need both to drop changed pages from the cache. */
  CF_PURGE_TOKEN?: string;
  CF_ZONE_ID?: string;
  /** Not used at launch. */
  ANTHROPIC_API_KEY?: string;
  /** JWKS JSON. Honoured only when ENVIRONMENT is 'test'. */
  ACCESS_TEST_JWKS?: string;
}

export const env = workerEnv as Env;
