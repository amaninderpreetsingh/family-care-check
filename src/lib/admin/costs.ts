// Daily caps and spending of the features that can cost money. Days are UTC, as in guards/limits.ts.
import { getConfig } from '../db/app';
import { env } from '../env';
import type { BudgetFeature } from '../models/app';
import { ownerLog } from './modlog';

export const FEATURES: Record<BudgetFeature, string> = {
  web_reviews: 'Web-review summaries',
  discharge: 'Discharge photo reads',
  bills: 'Bill photo reads',
};
export const isFeature = (value: unknown): value is BudgetFeature =>
  typeof value === 'string' && Object.hasOwn(FEATURES, value);

/** Stops a slip of the keyboard from allowing a huge bill. */
export const MAX_CAP = 10_000;

interface Use {
  count: number;
  microUsd: number;
}
export interface FeatureCost {
  feature: BudgetFeature;
  /** Uses per day. 0 = off. */
  cap: number;
  today: Use;
  /** Today and the 29 days before it. */
  month: Use;
}

export async function getCosts(now = new Date()): Promise<FeatureCost[]> {
  const today = now.toISOString().slice(0, 10);
  const { results } = await env.DB.prepare(
    `SELECT feature, sum(count) AS month_count, sum(cost_micro_usd) AS month_cost,
       sum(iif(day = ?1, count, 0)) AS today_count, sum(iif(day = ?1, cost_micro_usd, 0)) AS today_cost
     FROM budget_counters WHERE day BETWEEN date(?1, '-29 days') AND ?1 GROUP BY feature`,
  )
    .bind(today)
    .all<{ feature: string; month_count: number; month_cost: number; today_count: number; today_cost: number }>();

  return Promise.all(
    (Object.keys(FEATURES) as BudgetFeature[]).map(async (feature) => {
      const used = results.find((row) => row.feature === feature);
      return {
        feature,
        cap: await getConfig(`cap.${feature}`),
        today: { count: used?.today_count ?? 0, microUsd: used?.today_cost ?? 0 },
        month: { count: used?.month_count ?? 0, microUsd: used?.month_cost ?? 0 },
      };
    }),
  );
}

/** The cap typed into the form, or null if it isn't a whole number from 0 to MAX_CAP. */
export function parseCap(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{1,5}$/.test(value.trim())) return null;
  const cap = Number(value);
  return cap <= MAX_CAP ? cap : null;
}

export async function setCap(feature: BudgetFeature, cap: number): Promise<void> {
  const key = `cap.${feature}` as const;
  const from = await getConfig(key);
  if (from === cap) return;
  await env.DB.batch([
    ownerLog({ objectType: 'config', objectId: key, action: 'cap_changed', details: { from, to: cap } }),
    env.DB.prepare('UPDATE config SET value_json = ?, updated_at = ? WHERE key = ?').bind(
      JSON.stringify(cap),
      new Date().toISOString(),
      key,
    ),
  ]);
}
