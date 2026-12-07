import { beforeEach, expect, test, vi } from 'vitest';
import { discharge, plan, share, submitShare } from '../../../src/lib/store/session';

let saved: Map<string, string>;
beforeEach(() => {
  saved = new Map();
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => void saved.set(k, v),
    removeItem: (k: string) => void saved.delete(k),
  });
});

const review = { relationship: 'family', ratings: { care: 4, food: null }, review_text: 'Kind staff.' } as const;

test('plan answers, share draft and discharge list round-trip, one step at a time', () => {
  expect(plan.get()).toEqual({});
  expect(plan.update({ who: 'parent' })).toBe(true);
  plan.update({ help: ['memory'] });
  share.update(review);
  discharge.update({ names: [{ raw_name: 'Sky1ine Hlth', slug: null }], stay: 'rehab' });

  expect(plan.get()).toEqual({ who: 'parent', help: ['memory'] });
  expect(share.get()).toEqual(review);
  expect(discharge.get()).toEqual({ names: [{ raw_name: 'Sky1ine Hlth', slug: null }], stay: 'rehab' });
});

test('the share draft survives a failed submit and is cleared by a good one', async () => {
  plan.update({ who: 'me' });
  share.update(review);
  await expect(submitShare(() => Promise.reject(new Error('offline')))).rejects.toThrow('offline');
  expect(share.get()).toEqual(review);

  let sent: unknown;
  await submitShare(async (draft) => {
    sent = draft;
  });
  expect(sent).toEqual(review);
  expect(share.get()).toEqual({});
  expect(plan.get()).toEqual({ who: 'me' });
});

test('blocked or damaged storage reads as empty, and a failed save is reported', () => {
  plan.update({ who: 'me' });
  for (const key of saved.keys()) saved.set(key, '{"who":');
  expect(plan.get()).toEqual({});

  vi.stubGlobal('sessionStorage', undefined);
  expect(plan.get()).toEqual({});
  expect(plan.update({ who: 'me' })).toBe(false);
});
