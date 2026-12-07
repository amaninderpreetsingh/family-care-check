import { expect, test } from 'vitest';
import { schemas } from '../../../src/content.config';

const base = {
  title: 'Being asked to leave',
  description: 'What to do first.',
  sources: [{ title: 'Department of Aging', url: 'https://aging.ca.gov/' }],
  last_reviewed: '2026-12-05',
};
const contact = { name: 'State office', phone: '1-844-538-8766', text: 'Takes complaints.' };
const good = {
  guides: base,
  problems: {
    ...base,
    order: 1,
    option: { title: "They're being asked to leave", text: 'An eviction notice.' },
    regulators: { snf: { ...contact, agency: 'cdph' }, rcfe: { ...contact, agency: 'ccld' } },
    today: ['Get the notice in writing.'],
    steps: [{ title: 'Read the notice', text: 'Look for the reason.' }],
    letter: 'To: [Facility name]',
  },
  legal: { ...base, legal_review: 'pending' },
  helplines: {
    sources: base.sources,
    last_reviewed: base.last_reviewed,
    name: 'HICAP',
    kind: 'hicap',
    phone: '1-800-434-0222',
    text: 'Free Medicare advice.',
    counties: 'all',
  },
};
const names = Object.keys(good) as (keyof typeof good)[];
/** The fields the schema rejects once `change` is applied to a good entry. */
const rejects = (name: keyof typeof good, change: object) => [
  ...new Set(schemas[name].safeParse({ ...good[name], ...change }).error?.issues.map((i) => i.path[0])),
];

test.each(names)('%s: needs sources with a title and url, and a last_reviewed date', (name) => {
  expect(rejects(name, {})).toEqual([]);
  for (const sources of [undefined, [], [{ title: 'No url' }], [{ url: 'https://aging.ca.gov/' }]]) {
    expect(rejects(name, { sources }), JSON.stringify(sources)).toEqual(['sources']);
  }
  // A blank YAML value is null, which z.coerce.date() would read as 1970.
  for (const last_reviewed of [undefined, null, 'soon']) {
    expect(rejects(name, { last_reviewed }), String(last_reviewed)).toEqual(['last_reviewed']);
  }
});

test('legal pages need a legal_review status', () => {
  expect(rejects('legal', { legal_review: undefined })).toEqual(['legal_review']);
  expect(rejects('legal', { legal_review: 'done' })).toEqual(['legal_review']);
});

test('an unquoted YAML date keeps its day, and affiliate links are off unless turned on', () => {
  const guide = schemas.guides.parse({ ...base, last_reviewed: new Date('2026-12-05') });
  expect(guide).toMatchObject({ last_reviewed: '2026-12-05', affiliate_allowed: false, reviewer: null });
});
