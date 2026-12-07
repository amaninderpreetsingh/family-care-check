import { expect, type Page, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

const year = new Date().getFullYear();
const heading = (page: Page, name: string) => expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
const next = (page: Page) => page.getByRole('button', { name: 'Continue' }).click();
const saved = (page: Page, slot: string) =>
  page.evaluate((key) => JSON.parse(sessionStorage.getItem(`fcc:v1:${key}`) ?? '{}') as Record<string, unknown>, slot);
const rate = (page: Page, topic: string, answer: string) =>
  page.getByRole('group', { name: topic, exact: true }).getByRole('radio', { name: answer }).check();

const devonshire = {
  slug: 'devonshire-oaks-nursing-center-redwood-city-ca',
  name: 'Devonshire Oaks Nursing Center',
  city: 'Redwood City',
  kind: 'snf',
};

async function photograph(page: Page, html: string) {
  const desk = await page.context().newPage();
  await desk.setViewportSize({ width: 900, height: 600 });
  await desk.setContent(`<body style="margin:0;padding:60px;background:#f4f2ec;font:26px Arial,sans-serif">${html}`);
  const buffer = await desk.screenshot({ type: 'jpeg', quality: 90 });
  await desk.close();
  return { name: 'bill.jpg', mimeType: 'image/jpeg', buffer };
}

test('steps 1 to 4b keep the place, ratings and a price checked against the bill', async ({ page }, testInfo) => {
  test.slow(); // reads a photo
  const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(`${name}.png`), fullPage: true });
  const uploads: string[] = [];
  page.context().on('request', (request) => {
    if (request.method() !== 'GET') uploads.push(request.url());
  });
  const problem = page.getByRole('alert').filter({ hasText: 'There’s a problem' });

  // Nothing picked: the summary gets focus and links to the field.
  await page.goto('/share');
  await heading(page, 'Share your experience');
  await next(page);
  await expect(problem).toBeFocused();
  await problem.getByRole('link', { name: 'Type the name, then pick the place from the list' }).click();
  const name = page.getByLabel('Name of the nursing home or assisted living');
  await expect(name).toBeFocused();
  await name.pressSequentially('devonsh');
  await page.getByRole('radio', { name: /^Devonshire Oaks Nursing Center/ }).check();
  await expectNoHorizontalScroll(page);
  await shot('1-facility');
  await next(page);

  await heading(page, 'About you and this place');
  await page.getByRole('radio', { name: 'I worked there in the past' }).check();
  await page.getByLabel('From').selectOption(String(year));
  await page.getByLabel('To', { exact: true }).selectOption(String(year - 1));
  await next(page);
  await expect(problem.getByRole('link')).toHaveText(['The “To” year can’t be before the “From” year']);
  await shot('2-about');
  await page.getByLabel('To', { exact: true }).selectOption('Still there');
  await next(page);
  await expect(problem.getByRole('link')).toHaveText(['Current staff can’t review their own place. Choose the year you left']);
  await page.getByRole('radio', { name: 'A family member or friend lives or lived there' }).check();
  await next(page);

  await heading(page, 'How was it?');
  await rate(page, 'Care', '4 out of 5');
  await rate(page, 'Staff', '3 out of 5');
  await rate(page, 'Communication', '2 out of 5');
  await page.getByText('Rate 3 more: cleanliness, food, safety').click();
  await rate(page, 'Cleanliness', '5 out of 5');
  await rate(page, 'Food', 'Don’t know');
  await rate(page, 'Safety', '1 out of 5');
  await rate(page, 'Would you choose it again?', 'Not sure');
  await expectNoHorizontalScroll(page);
  await shot('3-ratings');
  await next(page);

  await heading(page, 'What did you pay? (optional)');
  const bill = await photograph(
    page,
    '<h2>Devonshire Oaks</h2><p>Statement date: 11/01/2026</p><p>Room and board 31 days @ 410.00 12,710.00</p><p>Supplies 85.00</p>',
  );
  await page.emulateMedia({ reducedMotion: 'reduce' }); // no page transition in the screenshot
  await expectNoHorizontalScroll(page);
  await shot('4-price');
  const choosing = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Choose a saved photo' }).click();
  await (await choosing).setFiles(bill);
  await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled(); // or the photo would be lost

  await expect(page).toHaveURL('/share/price-check', { timeout: 30_000 });
  await heading(page, 'Check the price on your bill');
  await expect(page.getByRole('img', { name: 'Your photo of the bill' })).toBeVisible();
  const rateGroup = page.getByRole('group', { name: 'Daily or monthly rate' });
  await expect(rateGroup).toContainText('Check this.');
  await expect(rateGroup.getByLabel('Dollars')).toHaveValue('410');
  await expect(rateGroup.getByLabel('For each')).toHaveValue('day');
  await expect(page.getByRole('radio', { name: 'Memory care' })).toBeHidden(); // assisted living only
  await page.getByRole('radio', { name: 'Long-term care' }).check();
  const extra = page.getByLabel('Extra charges, in dollars');
  await extra.fill('eighty');
  await next(page);
  await expect(problem.getByRole('link')).toHaveText(['Enter the amount as a number, like 150']);
  await extra.fill('$85.00');
  await page.getByLabel('Who paid').selectOption('Our own money');
  await expectNoHorizontalScroll(page);
  await shot('4b-check');
  await next(page);
  await expect(page).toHaveURL('/share/review');

  expect(await saved(page, 'share')).toEqual({
    facility: { ...devonshire, capacity: expect.any(Number) },
    relationship: 'family',
    from_year: year,
    to_year: 'now',
    insider: false,
    ratings: { care: 4, staff: 3, communication: 2, cleanliness: 5, food: null, safety: 1 },
    choose_again: 'not_sure',
    price: {
      stay: 'long_term',
      rate: { amount: 410, per: 'day' },
      extra_charges: 85,
      who_paid: 'own_money',
      bill_month: '2026-11',
    },
  });
  expect((await saved(page, 'share-bill')).jpeg).toMatch(/^data:image\/jpeg;base64,/);
  expect(uploads).toEqual([]);
});

test('a link from another home starts a new draft, and its price can be typed', async ({ page }) => {
  await page.goto('/share/ratings');
  await expect(page).toHaveURL('/share/facility'); // no place chosen yet
  await page.evaluate(
    (draft) => {
      sessionStorage.setItem('fcc:v1:share', draft);
      sessionStorage.setItem('fcc:v1:share-bill', '{"jpeg":"data:image/jpeg;base64,AA==","read":[]}');
    },
    JSON.stringify({ facility: { ...devonshire, capacity: 39 }, ratings: { care: 1 }, choose_again: 'no' }),
  );
  await page.goto('/share?f=atria-at-foster-square-foster-city-ca');
  await expect(page.getByText('Foster City. Assisted living.')).toBeVisible();
  await next(page);
  await heading(page, 'About you and this place');
  expect(await saved(page, 'share-bill')).toEqual({});
  expect(Object.keys(await saved(page, 'share'))).toEqual(['facility']);

  await page.goto('/share/price');
  await page.getByText('Type the amounts instead').click();
  await page.getByRole('radio', { name: 'Memory care' }).check();
  await page.getByLabel('Dollars', { exact: true }).fill('7,250');
  await page.getByLabel('For each').selectOption('Month');
  await next(page);
  await expect(page).toHaveURL('/share/review');
  expect((await saved(page, 'share')).price).toEqual({ stay: 'memory_care', rate: { amount: 7250, per: 'month' } });
});
