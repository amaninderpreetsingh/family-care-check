// Care plans saved by email. Whoever has the link can open or delete the plan. Its token is
// only ever in the email: the database has its SHA-256.
import { z } from 'zod';
import checklist from '../../data/plan/checklist.json';
import { createToken, hashToken, saveEmail } from '../auth/magic';
import type { Email } from '../crypto/email';
import { sendEmail } from '../email/resend';
import { planEmail } from '../email/templates';
import { env } from '../env';
import { MILES, QUESTIONS, type Step } from './questions';
import type { PlanAnswers } from './types';

const LIFETIME = 180 * 24 * 60 * 60 * 1000;

const choice = (step: Exclude<Step, 'where'>) => {
  const question = QUESTIONS.find((q) => q.step === step);
  if (!question || question.kind === 'where') throw new Error(`No choices for ${step}`);
  return z.enum(question.options.map(({ value }) => value));
};
const choices = (step: 'help' | 'coverage') => z.array(choice(step)).max(10);

const where = z
  .object({ zip: z.string().regex(/^\d{5}$/), max_miles: z.literal(MILES) })
  // The plan page looks these up again from the ZIP code.
  .transform((kept) => ({ ...kept, lat: null, lng: null, county: null }));

/**
 * Only our own choices and a ZIP code, never free text: anyone can send a plan to
 * any address, so it must not be able to carry their words.
 */
export const savedPlanSchema = z.object({
  answers: z
    .object({
      who: choice('who'),
      where,
      help: choices('help'),
      when: choice('when'),
      savings: choice('savings'),
      income: choice('income'),
      home: choice('home'),
      veteran: choice('veteran'),
      coverage: choices('coverage'),
    } satisfies Record<Step, z.ZodType>)
    .partial()
    .refine((answers) => Object.keys(answers).length > 0)
    .transform((answers) => answers as Partial<PlanAnswers>),
  /** The ticked steps. */
  done: z.array(z.enum(Object.keys(checklist))).max(20),
});
export type SavedPlan = z.output<typeof savedPlanSchema>;

/** Saves the plan and emails its link. Throws, and keeps no plan, if the email wasn't sent. Call guardRequest() first. */
export async function savePlan(email: Email, plan: SavedPlan, now = new Date()): Promise<void> {
  const id = crypto.randomUUID();
  const token = createToken();
  await env.DB.prepare(
    'INSERT INTO saved_plans (id, email_id, token_sha256, plan_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(
      id,
      await saveEmail(email, now),
      await hashToken(token),
      JSON.stringify(plan),
      now.toISOString(),
      new Date(now.getTime() + LIFETIME).toISOString(),
    )
    .run();
  try {
    // SITE_URL, never the request's host: a forged Host header would send the token elsewhere.
    await sendEmail(email, planEmail(new URL(`/plan/saved/${id}?t=${token}`, env.SITE_URL)));
  } catch (error) {
    await env.DB.prepare('DELETE FROM saved_plans WHERE id = ?').bind(id).run();
    throw error;
  }
}

const OPENS = 'id = ?1 AND token_sha256 = ?2 AND expires_at > ?3';

/** Null for a wrong token and for a plan that is deleted or expired, so a guesser learns nothing. */
export async function openPlan(id: string, token: string | null, now = new Date()): Promise<SavedPlan | null> {
  const json = await env.DB.prepare(`SELECT plan_json FROM saved_plans WHERE ${OPENS}`)
    .bind(id, await hashToken(token ?? ''), now.toISOString())
    .first<string>('plan_json');
  return json === null ? null : (JSON.parse(json) as SavedPlan);
}

/** False when the link doesn't open a plan. */
export async function deletePlan(id: string, token: string | null, now = new Date()): Promise<boolean> {
  const deleted = await env.DB.prepare(`DELETE FROM saved_plans WHERE ${OPENS} RETURNING id`)
    .bind(id, await hashToken(token ?? ''), now.toISOString())
    .first();
  return deleted !== null;
}
