import { expect, test, type Page } from '@playwright/test';

const LIST = `
  <h2>Skilled Nursing Facilities</h2>
  <p>Patient: Mary Smith</p>
  <p>1. Westwood Post Acute<br>1601 Petersen Ave, San Jose, CA 95129<br>(408) 253-7502</p>
  <p>2. Devonshire Oaks Nursing Center<br>3635 Jefferson Ave, Redwood City, CA 94062<br>(650) 366-9503</p>`;

/** A photo of a printed list on a table, a little crooked. */
async function photograph(page: Page, blur: number) {
  const desk = await page.context().newPage();
  await desk.setViewportSize({ width: 900, height: 700 });
  await desk.setContent(`<body style="margin:0;background:#8a7a66">
    <div style="margin:50px;padding:40px;background:#f4f2ec;font:22px Arial,sans-serif;transform:rotate(1.5deg);filter:blur(${blur}px)">${LIST}</div>`);
  const buffer = await desk.screenshot({ type: 'jpeg', quality: 90 });
  await desk.close();
  return { name: 'list.jpg', mimeType: 'image/jpeg', buffer };
}

const saved = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.getItem('fcc:v1:discharge') ?? 'null'));

test('a photo of the list is read on the device and never sent', async ({ page, baseURL }, testInfo) => {
  test.slow(); // reads two photos
  const sent: string[] = [];
  // The context also sees what the OCR worker asks for.
  page.context().on('request', (request) => {
    const { origin, protocol } = new URL(request.url());
    const local = origin === baseURL || protocol === 'blob:' || protocol === 'data:';
    if (!local || request.method() !== 'GET') sent.push(`${request.method()} ${request.url()} ${request.postData()}`);
  });
  const ocr = page.waitForRequest(/\/vendor\/tesseract\/worker\.min\.js$/);
  await page.goto('/discharge');
  const main = page.getByRole('main');
  const choose = async (button: string, blur: number) => {
    const photo = await photograph(page, blur);
    const choosing = page.waitForEvent('filechooser');
    await main.getByRole('button', { name: button }).click();
    await (await choosing).setFiles(photo);
  };

  await choose('Choose a saved photo', 8);
  await ocr;
  const alert = main.getByRole('alert');
  await expect(alert).toContainText('We couldn’t read this photo', { timeout: 30_000 });
  await expect(alert).toContainText('lay the page flat, use bright light, and get the whole list in the photo');
  await expect(alert.getByRole('button', { name: 'Type the names instead' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('unreadable.png'), fullPage: true });
  expect(await saved(page)).toBeNull();

  await choose('Try another photo', 0);
  await expect(page).toHaveURL(/\/discharge\/check$/, { timeout: 30_000 });
  expect(await saved(page)).toEqual({
    names: [
      { raw_name: 'Westwood Post Acute', slug: null },
      { raw_name: 'Devonshire Oaks Nursing Center', slug: null },
    ],
  });

  // Only the names of the places leave the device: no photo, no patient name, nothing else on the page.
  await expect(page.getByRole('heading', { level: 1, name: 'We found 2 names.' })).toBeVisible();
  expect(sent).toEqual([`POST ${baseURL}/api/discharge/match {"names":["Westwood Post Acute","Devonshire Oaks Nursing Center"]}`]);
  expect((await page.request.post('/api/discharge/read', { headers: { origin: baseURL! } })).status()).toBe(404);
});

test('the text box keeps confirmed places and shows the newest list', async ({ page }) => {
  const confirmed = { names: [{ raw_name: 'Westwood Post Acute', slug: 'westwood-post-acute' }] };
  const store = (list: object) =>
    page.evaluate((json) => sessionStorage.setItem('fcc:v1:discharge', json), JSON.stringify(list));
  await page.goto('/urgent');
  await store(confirmed);
  await page.goto('/discharge');
  const names = page.getByRole('textbox', { name: 'Names of the places, one per line' });
  await expect(names).toHaveValue('Westwood Post Acute');

  // Edited, then changed back.
  await names.fill('Westwood Post');
  await names.fill('Westwood Post Acute');
  expect(await saved(page)).toEqual(confirmed);

  // The browser loaded this page early, and the list changed before it was opened.
  await store({ names: [{ raw_name: 'Vista Manor', slug: null }] });
  await page.evaluate(() => document.dispatchEvent(new Event('prerenderingchange')));
  await expect(names).toHaveValue('Vista Manor');
});
