import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, expect, test } from 'vitest';
import Families from '../../../src/components/facility/Families.astro';
import type { FacilityReviews, PublicReview } from '../../../src/lib/db/reviews-read';

const none: FacilityReviews = { too_few_reports: false, min_reports: 3, reviews: [], prices: [], summary: null, removed: {}, held: false };
const review: PublicReview = {
  id: 7,
  relationship: 'family_friend',
  from_year: 2025,
  to_year: 2026,
  ratings: { care: 2, staff: 4 },
  would_choose_again: 'no',
  body: 'Call lights went unanswered.',
  tip: null,
  display_name: null,
  bill_verified: false,
  reply: null,
};
const GOOGLE = '<div id="google">What families say on Google</div>';
const FIRST = 'No family reviews yet. Be the first.';

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});

const render = (over: Partial<FacilityReviews> = {}) =>
  container.renderToString(Families, {
    props: { facility: { slug: 'devonshire-oaks' }, reviews: { ...none, ...over } },
    slots: { google: GOOGLE },
  });
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('our reviews and Google are in separate boxes, with no web summary', async () => {
  const html = await render({ reviews: [review] });
  const ours = html.match(/<div class="source-box" data-our-reviews[^>]*>(.*?)<\/ul>\s*<\/div>/s)?.[1] ?? '';
  expect(text(ours)).toContain('Reviews on Family Care Check');
  expect(text(ours)).toContain('Call lights went unanswered.');
  expect(ours).not.toContain('Google');
  expect(html.split(GOOGLE)).toHaveLength(2);
  expect(text(html)).not.toMatch(/across the web|from the web/);
});

test('an empty page asks for the first review and still has the Google box', async () => {
  const html = await render();
  expect(text(html)).toContain(FIRST);
  expect(html).toContain('href="/share?f=devonshire-oaks"');
  expect(html).not.toContain('data-our-reviews');
  expect(html).toContain(GOOGLE);
});

test('a small home with too few reports explains why, and never claims there are none', async () => {
  const html = text(await render({ too_few_reports: true, min_reports: 4 }));
  expect(html).toContain('In a small home, a review or price could identify a family. We show them after 4 or more families have shared');
  expect(html).not.toContain(FIRST);
  expect(text(await render())).not.toContain('In a small home');
});

test('removed reviews are counted by reason', async () => {
  const html = text(await render({ reviews: [review], removed: { names: 2, spam_ads: 1 } }));
  expect(html).toContain('Removed: 3 reviews (2 for naming someone, 1 as spam or an ad). We never remove a review for being negative.');
  expect(text(await render({ reviews: [review] }))).not.toContain('Removed:');
});

test('the unusual-activity note shows only while reviews are held', async () => {
  expect(text(await render({ held: true }))).toContain('Unusual activity');
  expect(text(await render())).not.toContain('Unusual activity');
});

test('what people wrote is shown as plain text', async () => {
  const bad = '<img src=x onerror=alert(1)>';
  const html = await render({
    reviews: [{ ...review, body: bad, tip: bad, display_name: bad, reply: bad }],
    summary: { content: { text: bad }, review_count: 3, generated_at: '2026-12-03T20:00:00.000Z' },
  });
  expect(html).not.toContain('<img');
  expect(html.match(/&lt;img src=x/g)).toHaveLength(5);
});

test('prices are ranges, and former staff are never labelled as family', async () => {
  const html = text(
    await render({
      reviews: [{ ...review, relationship: 'former_staff', display_name: 'Sam' }],
      prices: [{ stay_type: 'long_term', period: 'month', low: 9500, high: 11000, families: 3, bill_verified: 1 }],
    }),
  );
  expect(html).toContain('$9,500 to $11,000 a month for long-term care, from 3 families, 1 verified with a bill');
  expect(html).toContain('Sam, 2025 to 2026 Reported by former staff');
});

test('"Be the first" never shows beside held or removed reviews', async () => {
  for (const over of [{ held: true }, { removed: { names: 1 } }]) {
    const html = text(await render(over));
    expect(html).toContain('No reviews to show right now.');
    expect(html).not.toContain(FIRST);
  }
});

test('without a Google place ID, nothing promises Google reviews and the Yelp link is in plain view', async () => {
  const html = await container.renderToString(Families, {
    props: { facility: { slug: 'devonshire-oaks' }, reviews: none, google: false },
    slots: { google: '<a href="https://www.yelp.com/">Read reviews on Yelp</a>' },
  });
  expect(text(html)).not.toContain('Google');
  expect(html).not.toContain('<details');
  expect(html.match(/Read reviews on Yelp/g)).toHaveLength(1);
});
