import { DurableObject } from 'cloudflare:workers';

const MAX_CALLS = 60;
const WINDOW_MS = 60_000;

/**
 * Counts one visitor's calls to /api/discharge/match. Each hashed IP has its own object.
 * The window starts at the first call. A 40-name list is 20 calls.
 */
export class MatchLimit extends DurableObject {
  /** Counts one call. False when the visitor is over the limit; a refused call writes nothing. */
  async take(): Promise<boolean> {
    const { storage } = this.ctx;
    const now = Date.now();
    let window = storage.kv.get<{ count: number; end: number }>('window');
    if (!window || window.end <= now) {
      window = { count: 0, end: now + WINDOW_MS };
      await storage.setAlarm(window.end);
    }
    if (window.count >= MAX_CALLS) return false;
    storage.kv.put('window', { ...window, count: window.count + 1 });
    return true;
  }

  /** The window is over: leave nothing stored about the visitor. */
  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
