// Stands in for `cloudflare:workers` in the node "unit" project, which has no
// bindings. A test that needs D1 or R2 belongs in tests/worker.
export const env = {
  ENVIRONMENT: 'test',
  INDEXING: 'off',
  CACHE_VERSION: 'test',
  SITE_URL: 'http://127.0.0.1:4321',
  FAKE_EXTERNALS: '1',
  PUBLIC_TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
  PUBLIC_CF_ANALYTICS_TOKEN: '',
  PUBLIC_GOOGLE_MAPS_BROWSER_KEY: '',
};

export function waitUntil(_promise: Promise<unknown>): void {}
