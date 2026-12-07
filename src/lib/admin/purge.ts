import { env } from '../env';
import { cacheKey } from '../http/cache';

/** Per request, on the Free plan. */
const MAX_URLS = 100;

export type PurgeResult = 'purged' | 'not configured' | 'failed';

/**
 * Drops pages such as '/facility/{slug}' from the cache. Call it after the change is
 * saved. It never throws: unless it returns 'purged', tell the owner that visitors may
 * see the old page until its cache time runs out (1 hour for a facility page).
 */
export async function purgePages(paths: string[]): Promise<PurgeResult> {
  if (env.FAKE_EXTERNALS) return 'purged';
  if (!env.CF_ZONE_ID || !env.CF_PURGE_TOKEN) return 'not configured';
  try {
    const files = [...new Set(paths.map((path) => cacheKey(new URL(path, env.SITE_URL))))];
    for (let start = 0; start < files.length; start += MAX_URLS) {
      const response = await fetch(`https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}/purge_cache`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.CF_PURGE_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: files.slice(start, start + MAX_URLS) }),
        signal: AbortSignal.timeout(10_000),
      });
      const { success } = (await response.json()) as { success?: boolean };
      if (!response.ok || !success) throw new Error(`HTTP ${response.status}`);
    }
    return 'purged';
  } catch (error) {
    console.error('cache purge failed:', error instanceof Error ? error.message : 'unknown error');
    return 'failed';
  }
}
