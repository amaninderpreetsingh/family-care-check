import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, expect, test } from 'vitest';
import Alert from '../../../src/components/ui/Alert.astro';
import Badge from '../../../src/components/ui/Badge.astro';
import PhoneLink from '../../../src/components/ui/PhoneLink.astro';
import Score from '../../../src/components/ui/Score.astro';
import SourcedItem from '../../../src/components/ui/SourcedItem.astro';
import StarsBox from '../../../src/components/ui/StarsBox.astro';

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('a status badge has a shape icon and words, not just a colour', async () => {
  const html = await container.renderToString(Badge, {
    props: { kind: 'serious' },
    slots: { default: 'Serious problem' },
  });
  expect(html).toContain('<use href="#i-serious"');
  expect(text(html)).toBe('Serious problem');
});

test('an alert is a note unless the user triggered it', async () => {
  const props = { kind: 'caution', title: 'Check the date' };
  expect(await container.renderToString(Alert, { props })).toContain('role="note"');
  const triggered = await container.renderToString(Alert, { props: { ...props, userTriggered: true } });
  expect(triggered).toContain('role="alert"');
});

test('the score is a labelled draft group that opens How we score, even at 0', async () => {
  const html = await container.renderToString(Score, { props: { value: 0 } });
  expect(html).toMatch(/<div[^>]* role="group" aria-label="Quality score 0 out of 100, draft"/);
  expect(html).toMatch(/<button[^>]* data-dialog="dlg-score"[^>]* aria-label="How we score"/);
  expect(text(html)).toContain('Draft');
});

test('a missing score says so and never shows a number', async () => {
  const html = await container.renderToString(Score, { props: { value: null } });
  expect(html).toContain('aria-label="Not enough data to score"');
  expect(text(html)).not.toMatch(/\d|null/);
});

test('the stars box shows Medicare stars and No score yet, rated or not', async () => {
  const rated = await container.renderToString(StarsBox, { props: { stars: 3 } });
  expect(rated.match(/is-on/g)).toHaveLength(3);
  expect(text(rated)).toBe('3 of 5 Medicare stars No score yet');
  const unrated = await container.renderToString(StarsBox, { props: { stars: null } });
  expect(text(unrated)).toBe('No Medicare stars No score yet');
});

test('a sourced item keeps quotes verbatim and links to the original and the error form', async () => {
  const html = await container.renderToString(SourcedItem, {
    props: {
      plain: 'A resident fell.',
      quotes: [{ text: 'Resident 1  fell at 5:40 a.m. [sic]' }, { text: 'No staff were in the room.' }],
      sourceUrl: 'https://example.org/report.pdf',
      facility: 'devonshire-oaks',
      item: 'F689&G',
    },
  });
  expect(text(html)).toContain('A resident fell.');
  expect([...html.matchAll(/<blockquote[^>]*>(.*?)<\/blockquote>/gs)].map((m) => m[1])).toEqual([
    '“Resident 1  fell at 5:40 a.m. [sic]”',
    '“No staff were in the room.”',
  ]);
  expect(html).toMatch(/<a href="https:\/\/example\.org\/report\.pdf"[^>]*>Read the original<\/a>/);
  const href = html.match(/<a href="([^"]+)"[^>]*>Report an error<\/a>/)?.[1]?.replace(/&(amp|#38);/g, '&');
  expect(href).toBe('/correction?f=devonshire-oaks&item=F689%26G');
});

test('phone links dial the right number, including short codes and extensions', async () => {
  const dial = async (number: string) =>
    (await container.renderToString(PhoneLink, { props: { number } })).match(/href="(tel:[^"]+)"/)?.[1];
  expect(await dial('1-800-434-0222')).toBe('tel:+18004340222');
  expect(await dial('(650) 366-9503 ext. 12')).toBe('tel:+16503669503');
  expect(await dial('911')).toBe('tel:911');
});
