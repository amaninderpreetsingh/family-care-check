// Abuse and cost guards. Call guardRequest() in every public write or paid endpoint,
// before it stores anything or calls a paid service:
//
//   const verdict = await guardRequest(request, { feature: 'share', token, emailHmac, facilityId });
//   if (!verdict.ok) return Response.json({ error: verdict.reason }, { status: verdict.status });
//
// Limits and caps come from the `config` table. Windows are UTC hours and days.
import { getConfig } from '../db/app';
import { env } from '../env';
import type { BudgetFeature, ConfigKey, ConfigValue } from '../models/app';
import { verifyTurnstile } from './turnstile';

export type Denial =
  | { ok: false; reason: 'turnstile'; status: 403 }
  | { ok: false; reason: 'rate_limited'; status: 429; key: 'ip' | 'email' | 'facility' }
  | { ok: false; reason: 'over_budget'; status: 503 };
export type Verdict = { ok: true } | Denial;

type LimitKey = Extract<ConfigKey, `limit.${string}`>;

/** Each feature must pass the keys it has limits for, so none is skipped by mistake. */
export type GuardOptions = { token: unknown } & (
  // facilityId null: only the link is sent again, so the facility gets no new review.
  | { feature: 'share'; emailHmac: string; facilityId: string | null }
  | { feature: 'plan_save'; emailHmac: string }
  | { feature: 'corrections' | 'reports' | 'facility_reply' }
  // Paid: these also take one unit of their daily cap.
  | { feature: 'discharge' | 'web_reviews' }
);

/**
 * Turnstile, then the per-key limits, then the daily cap. It stops at the first
 * denial, so a bot or a blocked visitor can't use up a facility's limit or the cap.
 */
export async function guardRequest(request: Request, options: GuardOptions, now = new Date()): Promise<Verdict> {
  if (!(await verifyTurnstile(options.token))) return { ok: false, reason: 'turnstile', status: 403 };

  const ip = await hashIp(request.headers.get('CF-Connecting-IP'), now);
  if (!(await underLimit(`limit.${options.feature}.ip`, ip, now))) return rateLimited('ip');

  if (options.feature === 'share' || options.feature === 'plan_save') {
    if (!(await underLimit(`limit.${options.feature}.email`, options.emailHmac, now))) return rateLimited('email');
  }
  if (options.feature === 'share') {
    if (options.facilityId !== null && !(await facilityIsOpen(options.facilityId, now))) return rateLimited('facility');
  }
  if (options.feature === 'discharge' || options.feature === 'web_reviews') return reserveBudget(options.feature, now);
  return { ok: true };
}

const rateLimited = (key: 'ip' | 'email' | 'facility'): Denial => ({ ok: false, reason: 'rate_limited', status: 429, key });

/** Takes one unit of today's cap. Call it right before a paid call that guardRequest() doesn't cover. */
export async function reserveBudget(feature: BudgetFeature, now = new Date()): Promise<Verdict> {
  const cap = await getConfig(`cap.${feature}`);
  // One statement, so requests at the same moment can't both take the last unit.
  const taken = await env.DB.prepare(
    `INSERT INTO budget_counters (day, feature, count) SELECT ?1, ?2, 1 WHERE ?3 > 0
     ON CONFLICT (day, feature) DO UPDATE SET count = count + 1 WHERE count < ?3
     RETURNING count`,
  )
    .bind(utcDay(now), feature, cap)
    .first();
  return taken ? { ok: true } : { ok: false, reason: 'over_budget', status: 503 };
}

/** Adds what a paid call cost, for the admin cost panel. 1,000,000 micro-dollars = $1. */
export async function recordCost(feature: BudgetFeature, microUsd: number, now = new Date()): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO budget_counters (day, feature, cost_micro_usd) VALUES (?1, ?2, ?3)
     ON CONFLICT (day, feature) DO UPDATE SET cost_micro_usd = cost_micro_usd + ?3`,
  )
    .bind(utcDay(now), feature, Math.ceil(microUsd))
    .run();
}

/** False when today's emails are used up. Check it before storing anything that needs an email. */
export async function canSendEmail(now = new Date()): Promise<boolean> {
  const cap = await getConfig('cap.emails');
  const sent = await env.DB.prepare("SELECT count FROM budget_counters WHERE day = ? AND feature = 'emails'")
    .bind(utcDay(now))
    .first<number>('count');
  return (sent ?? 0) < cap - 1;
}

/**
 * Takes one of today's emails. Only takeEmail() calls this. The last one in the cap is kept for
 * the alert to the owner: 'last' takes it too, so the caller must send the alert.
 */
export async function reserveEmail(now = new Date()): Promise<'ok' | 'last' | 'refused'> {
  const cap = await getConfig('cap.emails');
  const count = await env.DB.prepare(
    `INSERT INTO budget_counters (day, feature, count) SELECT ?1, 'emails', iif(?2 = 2, 2, 1) WHERE ?2 > 1
     ON CONFLICT (day, feature) DO UPDATE SET count = count + iif(count = ?2 - 2, 2, 1) WHERE count < ?2 - 1
     RETURNING count`,
  )
    .bind(utcDay(now), cap)
    .first<number>('count');
  if (count === null) return 'refused';
  return count === cap ? 'last' : 'ok';
}

/** Makes room for a new photo in R2. False when it would pass the cap. Only the nightly job gives space back. */
export async function reserveStorage(bytes: number): Promise<boolean> {
  const room = await env.DB.prepare('UPDATE stored_bytes SET bytes = bytes + ?1 WHERE bytes + ?1 <= ?2 RETURNING bytes')
    .bind(bytes, await getConfig('cap.stored_bytes'))
    .first();
  return room !== null;
}

/**
 * HMAC of the visitor's IP with a key that changes every UTC day, so visits on
 * different days can't be linked. The IP itself is never stored or logged.
 * Requests without an IP share one hash.
 */
export async function hashIp(ip: string | null, now = new Date()): Promise<string> {
  // Without the secret anyone could reverse the hashes by trying every IPv4 address.
  if (!env.IP_SALT_SECRET) throw new Error('IP_SALT_SECRET is not set');
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(env.IP_SALT_SECRET + utcDay(now)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(ip ? network(ip) : 'unknown'));
  return Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** One home or phone has a whole IPv6 /64, so that counts as one visitor. IPv4 stays as is. */
function network(ip: string): string {
  if (!ip.includes(':') || !URL.canParse(`http://[${ip}]`)) return ip;
  const [head = '', tail] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array<string>(zeros).fill('0'), ...right].slice(0, 4).join(':');
}

/** Counts one use of `key`. False when it has already reached the limit. */
async function underLimit(configKey: LimitKey, key: string, now: Date): Promise<boolean> {
  const { max, per }: ConfigValue<LimitKey> = await getConfig(configKey);
  const { start, end } = windowAt(now, per);
  const [, counted] = await env.DB.batch([
    env.DB.prepare('DELETE FROM rate_limits WHERE expires_at <= ?').bind(now.toISOString()),
    env.DB.prepare(
      `INSERT INTO rate_limits (bucket, key, window_start, count, expires_at) SELECT ?1, ?2, ?3, 1, ?4 WHERE ?5 > 0
       ON CONFLICT (bucket, key, window_start) DO UPDATE SET count = count + 1 WHERE count < ?5
       RETURNING count`,
    ).bind(configKey.slice('limit.'.length), key, start, end, max),
  ]);
  return counted?.results.length === 1;
}

/**
 * Counts only reviews whose writer confirmed their email. If unconfirmed ones counted,
 * a facility could block its own reviews by sending 20 forms a day. Every share has a review.
 */
async function facilityIsOpen(facilityId: string, now: Date): Promise<boolean> {
  const { max, per } = await getConfig('limit.share.facility');
  const confirmed = await env.DB.prepare('SELECT count(*) AS n FROM reviews WHERE facility_id = ? AND verified_at >= ?')
    .bind(facilityId, windowAt(now, per).start)
    .first<number>('n');
  return confirmed !== null && confirmed < max;
}

/** The UTC hour or day that `now` is in. */
function windowAt(now: Date, per: 'hour' | 'day') {
  const length = per === 'hour' ? 3_600_000 : 86_400_000;
  const start = Math.floor(now.getTime() / length) * length;
  return { start: new Date(start).toISOString(), end: new Date(start + length).toISOString() };
}

const utcDay = (now: Date) => now.toISOString().slice(0, 10);
