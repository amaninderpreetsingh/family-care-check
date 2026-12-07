import { expect, type Page, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

const heading = (page: Page, name: string) => expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
const next = (page: Page) => page.getByRole('button', { name: 'Continue' }).click();
const COURT = 'We keep your email private, but a court can order us to share it.';

const draft = {
  facility: { slug: 'test-small-home', name: 'Test Small Home', city: 'San Mateo', kind: 'rcfe', capacity: 6 },
  relationship: 'resident',
  insider: false,
  from_year: 2025,
  to_year: 'now',
  ratings: { care: 2 },
  choose_again: 'no',
  price: { rate: { amount: 5250, per: 'month' } },
};

async function start(page: Page, answers: object, path: string) {
  await page.emulateMedia({ reducedMotion: 'reduce' }); // no page transition in the screenshots
  await page.goto('/share');
  await page.evaluate((json) => {
    sessionStorage.setItem('fcc:v1:share', json);
    sessionStorage.setItem('fcc:v1:share-bill', '{"jpeg":"data:image/jpeg;base64,/9j/AA==","read":[]}');
  }, JSON.stringify(answers));
  await page.goto(path);
}

// /api/share has its own tests, so its replies are made up here.
test('steps 5 to 8 send the review, keep it when sending fails, and can send the link again', async ({ page }, testInfo) => {
  test.slow(); // real Turnstile checks
  const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(`${name}.png`), fullPage: true });
  const problem = page.getByRole('alert').filter({ hasText: 'There’s a problem' });
  const failed = page.getByRole('alert').filter({ hasText: 'We couldn’t send this' });
  const posts: string[] = [];
  let reply: { status: number; json: object } = { status: 502, json: { error: 'email_failed', message: 'We couldn’t send the email. Try again later.' } };
  await page.route('**/api/share', async (route) => {
    posts.push(route.request().postDataBuffer()!.toString('latin1'));
    await route.fulfill(reply);
  });

  await start(page, draft, '/share/review');
  await heading(page, 'Write your review');
  await expect(page.getByText('No names of staff, residents or other families.')).toBeVisible();
  await next(page);
  await expect(problem.getByRole('link')).toHaveText(['Write your review']);
  await page.getByLabel('Your review').fill('Call bells went unanswered at night.');
  await page.getByLabel('One tip for a family visiting (optional)').fill('Visit after dinner.');
  await expectNoHorizontalScroll(page);
  await shot('5-review');
  await next(page);

  await heading(page, 'Your privacy');
  await expect(page.getByRole('button', { name: 'Continue' })).toBeEnabled(); // the saved answers are on the page
  await expect(page.getByRole('radio', { name: 'Anonymous' })).toBeChecked();
  await expect(page.getByText(COURT)).toBeVisible();
  await page.getByRole('radio', { name: 'With my first name' }).check();
  await next(page);
  await expect(problem.getByRole('link')).toHaveText(['Enter your first name, or choose “Anonymous”']);
  await page.getByLabel('Your first name').fill('Maria');
  await expect(page.getByRole('radio', { name: 'When it has been checked' })).toBeChecked();
  await page.getByRole('radio', { name: 'Only after I’ve moved out' }).check();
  await expectNoHorizontalScroll(page);
  await shot('6-privacy');
  await next(page);

  await heading(page, 'Confirm your email');
  await expect(page.getByText(COURT)).toBeVisible();
  const email = page.getByLabel('Your email address');
  const send = page.getByRole('button', { name: 'Send the link' });
  await email.fill('not an address');
  await send.click();
  await expect(problem.getByRole('link')).toHaveText(['Enter an email address like name@example.com']);
  await email.fill('maria@example.com');
  await expectNoHorizontalScroll(page);
  await shot('7-email');
  await send.click();
  await expect(failed).toContainText('We couldn’t send the email. Try again later.', { timeout: 20_000 });
  await shot('7-failed');
  reply = { status: 200, json: { submission_id: 'test-id' } };
  await send.click(); // the answers are still there

  await expect(page).toHaveURL('/share/check-email', { timeout: 20_000 });
  await heading(page, 'Check your email');
  expect(posts).toHaveLength(2);
  const json = /name="draft"\r\n\r\n(.*)\r\n/.exec(posts[1]!)![1]!;
  expect(JSON.parse(Buffer.from(json, 'latin1').toString())).toEqual({
    ...draft,
    review_text: 'Call bells went unanswered at night.',
    tip: 'Visit after dinner.',
    show_as: 'named',
    first_name: 'Maria',
    relation: '',
    publish: 'after_move_out',
  });
  expect(posts[1]).toContain('name="email"\r\n\r\nmaria@example.com\r\n');
  expect(posts[1]).toMatch(/name="cf-turnstile-response"\r\n\r\n\S+/);
  expect(posts[1]).toContain('name="bill"; filename="bill.jpg"\r\nContent-Type: image/jpeg\r\n\r\n\xff\xd8\xff');
  const stored = await page.evaluate(() => ({ ...sessionStorage, ...localStorage }) as Record<string, string>);
  expect(stored).not.toHaveProperty('fcc:v1:share');
  expect(stored).not.toHaveProperty('fcc:v1:share-bill');
  expect(JSON.stringify(stored)).not.toContain('maria@example.com');

  await expect(page.getByRole('link', { name: 'Back to Test Small Home' })).toHaveAttribute('href', '/facility/test-small-home#families');
  await page.getByText('Send the link again').click();
  await page.getByLabel('Your email address').fill('maria@example.com');
  await page.getByRole('button', { name: 'Send again' }).click();
  await expect(page.getByText('a new link is on its way')).toBeVisible({ timeout: 20_000 });
  await expectNoHorizontalScroll(page);
  await shot('8-check-email');
  expect(posts[2]).toContain('name="submission_id"\r\n\r\ntest-id\r\n');
  expect(posts[2]).not.toContain('name="draft"');
});

test('a home with more than 6 beds has no move-out choice, and the review can’t be skipped', async ({ page }) => {
  await start(page, { ...draft, facility: { ...draft.facility, capacity: 7 } }, '/share/privacy');
  await heading(page, 'Your privacy');
  await expect(page.getByRole('button', { name: 'Continue' })).toBeEnabled();
  await expect(page.getByRole('group', { name: 'When should it appear?' })).toBeHidden();
  await next(page);
  await expect(page).toHaveURL('/share/review');
});
