import { readFileSync } from 'node:fs';
import readability from 'text-readability';
import { expect, test } from 'vitest';
import { parse } from 'yaml';
import { schemas } from '../../../src/content.config';

const slugs = [
  'does-medicare-pay-for-assisted-living',
  'medicare-vs-medi-cal',
  'medicare-rehab-3-day-rule',
  'medi-cal-long-term-care',
  'va-aid-and-attendance',
  'paying-for-assisted-living',
];

function load(slug: string) {
  const file = readFileSync(new URL(`../../../src/content/guides/${slug}.md`, import.meta.url), 'utf8');
  const [, yaml = '', body = ''] = /^---\n(.*?)\n---\n(.*)$/s.exec(file) ?? [];
  // "Show 2 more" labels and phone numbers are not facts that need a source.
  const facts = body.replace(/<summary>.*?<\/summary>/gs, '').replace(/<p class="phone-line">.*?<\/p>/gs, '');
  return { data: schemas.guides.parse(parse(yaml)), blocks: facts.split(/\n\s*\n|\n(?=- |\d+\. )/) };
}

/** What a reader sees: no tags, link addresses or Markdown marks. */
const plain = (block: string) =>
  block
    .replace(/<[^>]+>/g, '')
    .replace(/\]\([^)]*\)/g, '')
    .replace(/^\s*(#+|-|\d+\.) /, '')
    .replace(/[[\]*]/g, '')
    .trim();

test.each(slugs)('%s: valid, not yet reviewed, grade 8 or lower, every number sourced', (slug) => {
  const { data, blocks } = load(slug);
  expect(data.reviewer).toBeNull();

  // A list item or heading ends like a sentence, so a list isn't read as one long sentence.
  const text = blocks.map(plain).filter(Boolean).map((b) => (/[.?!:]$/.test(b) ? b : `${b}.`)).join(' ');
  expect(readability.fleschKincaidGrade(text)).toBeLessThanOrEqual(8);

  const urls = data.sources.map((s) => s.url);
  const unsourced = [data.title, data.description, ...blocks].filter(
    (b) => /\d/.test(plain(b)) && !urls.some((url) => b.includes(`](${url})`) || b.includes(`href="${url}"`)),
  );
  expect(unsourced).toEqual([]);
});
