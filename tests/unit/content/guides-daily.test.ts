import { readdirSync, readFileSync } from 'node:fs';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import readability from 'text-readability';
import { expect, test, vi } from 'vitest';
import { parse } from 'yaml';
import { schemas } from '../../../src/content.config';
import Guide from '../../../src/pages/guides/[slug].astro';

// Only what the template adds around a guide is rendered here, so any component can stand in for its text.
vi.mock('astro:content', async () => ({
  defineCollection: (config: unknown) => config,
  getCollection: () => [],
  render: async () => ({ Content: (await import('../../../src/components/chrome/IconSprite.astro')).default, headings: [] }),
}));

const dir = new URL('../../../src/content/guides/', import.meta.url);
const all = readdirSync(dir).filter((file) => file.endsWith('.md')).map((file) => file.slice(0, -3));
const slugs = ['preventing-falls', 'sundowning', 'respite-care', 'hospice-in-assisted-living', 'sharing-care-with-siblings'];

function load(slug: string) {
  const file = readFileSync(new URL(`${slug}.md`, dir), 'utf8');
  const [, yaml = '', body = ''] = /^---\n(.*?)\n---\n(.*)$/s.exec(file) ?? [];
  return { data: schemas.guides.parse(parse(yaml)), body };
}

/** What a reader sees: no tags, link addresses or Markdown marks. */
const plain = (block: string) =>
  block
    .replace(/<[^>]+>/g, '')
    .replace(/\]\([^)]*\)/g, '')
    .replace(/^\s*(#+|-|\d+\.) /, '')
    .replace(/[[\]*]/g, '')
    .trim();

test.each(slugs)('%s: valid, grade 8 or lower, every number has a source beside it', (slug) => {
  const { data, body } = load(slug);

  // Phone numbers, 911 included, are not facts that need a source. Each paragraph and list item is one block.
  const blocks = body.replace(/<p class="phone-line">.*?<\/p>|(?<=call )911\b/gis, '').split(/\n\s*\n|\n(?=- |\d+\. )/);

  // A list item or heading ends like a sentence, so a list isn't read as one long sentence.
  const text = blocks.map(plain).filter(Boolean).map((b) => (/[.?!:]$/.test(b) ? b : `${b}.`)).join(' ');
  expect(readability.fleschKincaidGrade(text)).toBeLessThanOrEqual(8);

  const urls = data.sources.map((s) => s.url);
  const unsourced = [data.title, data.description, ...blocks].filter(
    (b) => /\d/.test(plain(b)) && !urls.some((url) => b.includes(`](${url})`)),
  );
  expect(unsourced).toEqual([]);
});

test('only the fall-safety guide has paid links, after a notice at the top', async () => {
  expect(all.filter((slug) => load(slug).data.affiliate_allowed)).toEqual(['preventing-falls']);

  const container = await AstroContainer.create();
  const render = (slug: string) =>
    container.renderToString(Guide, { props: { entry: { id: slug, data: load(slug).data } } });

  const falls = await render('preventing-falls');
  const notice = falls.indexOf('Some links on this page can pay us');
  expect(notice).toBeGreaterThan(-1);
  expect(notice).toBeLessThan(falls.indexOf('rel="sponsored'));
  expect(falls.match(/rel="sponsored/g)).toHaveLength(5);
  expect(falls.match(/Paid link: we may earn money if you buy\./g)).toHaveLength(5);

  expect(await render('sundowning')).not.toMatch(/sponsored|Paid link|can pay us|amazon/i);
});
