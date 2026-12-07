import { beforeEach, expect, test, vi } from 'vitest';

let saved: Map<string, string>;
let toasts: string[];
let store: typeof import('../../../src/scripts/compare-store.ts');

beforeEach(async () => {
  saved = new Map();
  toasts = [];
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => void saved.set(k, v),
  });
  const doc = new EventTarget();
  doc.addEventListener('fcc:toast', (e) => toasts.push((e as CustomEvent<{ message: string }>).detail.message));
  vi.stubGlobal('document', doc);
  vi.resetModules();
  store = await import('../../../src/scripts/compare-store.ts');
});

test('a pick is saved under fcc-compare, and a second toggle removes it', () => {
  store.toggleCompare('sonas-home', 'Sonas Home');
  expect(saved.get('fcc-compare')).toBe('["sonas-home"]');
  store.toggleCompare('sonas-home', 'Sonas Home');
  expect(saved.get('fcc-compare')).toBe('[]');
  expect(toasts).toEqual(['Sonas Home added to compare (1 of 4).', 'Sonas Home removed from compare.']);
});

test('the 5th place is refused with a toast, and the first 4 stay', () => {
  for (const s of ['a', 'b', 'c', 'd']) store.toggleCompare(s, s);
  toasts.length = 0;
  store.toggleCompare('e', 'E');
  expect(saved.get('fcc-compare')).toBe('["a","b","c","d"]');
  expect(toasts).toEqual(['You can compare up to 4 places. Remove one first.']);
});

test('picks come back on the next page; damaged or oversized data never breaks it', () => {
  saved.set('fcc-compare', '["a","b"]');
  expect(store.readCompare()).toEqual(['a', 'b']);
  saved.set('fcc-compare', '{not json');
  expect(store.readCompare()).toEqual([]);
  saved.set('fcc-compare', '["a","a",7,"x&y=1","b","c","d","e"]');
  expect(store.readCompare()).toEqual(['a', 'b', 'c', 'd']);
});

test('with storage blocked, picks still work on the page', () => {
  const blocked = () => {
    throw new Error('SecurityError');
  };
  vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked });
  store.toggleCompare('a', 'A');
  expect(store.readCompare()).toEqual(['a']);
});
