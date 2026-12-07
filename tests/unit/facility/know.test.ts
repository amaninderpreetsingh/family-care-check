import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, expect, test } from 'vitest';
import ThingsToKnow from '../../../src/components/facility/ThingsToKnow.astro';
import type { FacilityPage } from '../../../src/lib/models/pages';

type Model = Pick<FacilityPage, 'slug' | 'phone' | 'know' | 'questions_more' | 'call_first'>;

const from = { source_ids: ['cms'], as_of: '2026-11-01' };
const devonshire: Model = {
  slug: 'devonshire-oaks',
  phone: '(650) 366-9503',
  know: [
    { lead: 'A resident was harmed in August 2023.', text: 'A complaint inspection found it.', anchor: 'r-inspect', question: 'What did you change?', ...from },
    { lead: '3 state fines, $75,000 in total.', text: null, anchor: 'r-fines', question: 'How do you meet the minimum every day?', ...from },
    { lead: 'Almost 1 in 4 nursing hours came from temp staff.', text: null, anchor: 'r-staff', question: 'What is it today?', ...from },
  ],
  questions_more: [
    'How long have your aides worked here?',
    'Who checks medicines?',
    'What’s different now?',
    'How do you check pureed food?',
    'Can I see your inspection binder?',
  ],
  call_first: ['Is there a bed?', 'Is Mom’s insurance plan accepted?', 'What is the actual daily rate?'],
};

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});

const render = (over: Partial<Model> = {}) =>
  container.renderToString(ThingsToKnow, { props: { facility: { ...devonshire, ...over } } });
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const part = (html: string, tag: string) => html.match(new RegExp(`<${tag}[ >].*?</${tag}>`, 's'))?.[0] ?? '';

test('each of the 3 things has its own tour question and opens its record section', async () => {
  const html = await render();
  expect(text(html)).toContain('3 things to know before you visit');
  const items = [...part(html, 'ol').matchAll(/<li[ >].*?<\/li>/gs)].map((m) => m[0]);
  expect(items.map(text)).toEqual([
    'A resident was harmed in August 2023. A complaint inspection found it. See the inspections Ask “What did you change?”',
    '3 state fines, $75,000 in total. See the fines Ask “How do you meet the minimum every day?”',
    'Almost 1 in 4 nursing hours came from temp staff. See staffing Ask “What is it today?”',
  ]);
  expect(items.map((li) => li.match(/<a href="(#[^"]+)" data-acc-open="(#[^"]+)"/)?.slice(1))).toEqual([
    ['#r-inspect', '#r-inspect'],
    ['#r-fines', '#r-fines'],
    ['#r-staff', '#r-staff'],
  ]);
});

test('5 more questions start closed behind a disclosure', async () => {
  const more = part(await render(), 'details');
  expect(more).not.toMatch(/<details[^>]* open/);
  expect(text(part(more, 'summary'))).toBe('Show 5 more tour questions Hide questions');
  expect(more.match(/<li[ >]/g)).toHaveLength(5);
  expect(text(more)).toContain('“Can I see your inspection binder?”');
});

test('Call first lists what no record answers, with the home’s number', async () => {
  const box = part(await render(), 'aside');
  expect(text(box)).toContain(
    'Call first No public record can answer these: Is there a bed? Is Mom’s insurance plan accepted? What is the actual daily rate? Call (650) 366-9503',
  );
  expect(box).toContain('href="tel:+16503669503"');
  expect(part(await render({ phone: null }), 'aside')).not.toContain('tel:');
});

test('a closed license has no Call first box and no empty disclosure', async () => {
  const html = await render({ questions_more: [], call_first: [] });
  expect(html).not.toMatch(/<aside|<details/);
  expect(text(html)).not.toContain('Call first');
});
