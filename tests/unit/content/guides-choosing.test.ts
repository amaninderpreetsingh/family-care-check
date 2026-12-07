import { readFileSync } from 'node:fs';
import readability from 'text-readability';
import { expect, test } from 'vitest';
import { parse } from 'yaml';
import { schemas } from '../../../src/content.config';

const slugs = [
  'assisted-living-vs-nursing-home',
  'how-to-tour',
  'type-a-and-type-b-citations',
  'reading-nursing-home-inspections',
  'memory-care-questions',
];

/** What a reader sees: no tags, link addresses or Markdown marks. */
const plain = (block: string) =>
  block
    .replace(/<[^>]+>/g, '')
    .replace(/\]\([^)]*\)/g, '')
    .replace(/^\s*(#+|-|\d+\.) /, '')
    .replace(/[[\]*]/g, '')
    .trim();

test.each(slugs)('%s: valid, grade 8 or lower, every number has a source beside it', (slug) => {
  const file = readFileSync(new URL(`../../../src/content/guides/${slug}.md`, import.meta.url), 'utf8');
  const [, yaml = '', body = ''] = /^---\n(.*?)\n---\n(.*)$/s.exec(file) ?? [];
  const data = schemas.guides.parse(parse(yaml));

  // Phone numbers are not facts that need a source. Each paragraph and list item is one block.
  const blocks = body.replace(/<p class="phone-line">.*?<\/p>/gs, '').split(/\n\s*\n|\n(?=- |\d+\. )/);

  // A list item or heading ends like a sentence, so a list isn't read as one long sentence.
  const text = blocks.map(plain).filter(Boolean).map((b) => (/[.?!:]$/.test(b) ? b : `${b}.`)).join(' ');
  expect(readability.fleschKincaidGrade(text)).toBeLessThanOrEqual(8);

  const urls = data.sources.map((s) => s.url);
  const unsourced = [data.title, data.description, ...blocks].filter(
    (b) => /\d/.test(plain(b)) && !urls.some((url) => b.includes(`](${url})`)),
  );
  expect(unsourced).toEqual([]);
});
