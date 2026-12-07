import { expect, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

test('urgent help shows the 911 line and the options, and leads to the discharge page', async ({ page }, testInfo) => {
  await page.goto('/urgent');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1 })).toHaveText('Urgent help');
  await expect(main.getByRole('link', { name: 'Call 911' })).toHaveAttribute('href', 'tel:911');

  const options = main.getByRole('list', { name: 'What’s happening?' }).getByRole('link');
  await expect(options).toHaveCount(4);
  const hrefs = await options.evaluateAll((links) => links.map((a) => a.getAttribute('href')));
  expect(hrefs).toEqual(['/discharge', '/guides/preventing-falls', '/guides/respite-care', '/something-wrong']);
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('urgent.png'), fullPage: true });

  await options.first().click();
  await expect(page).toHaveURL(/\/discharge$/);
  await expect(main.getByRole('heading', { level: 1 })).toHaveText('Leaving the hospital');
});

test('a photo that can’t be read is never sent, and the names can be typed instead', async ({ page, baseURL }, testInfo) => {
  const sent: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET') sent.push(`${request.method()} ${request.url()} ${request.postData()}`);
  });
  await page.goto('/discharge');
  const main = page.getByRole('main');
  const rights = main.getByRole('region', { name: 'Know your rights: a 60-second read' });
  await expect(rights).toContainText('The hospital’s list isn’t your only choice.');
  await expect(rights).toContainText('Days 1 to 20 are covered in full.');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: testInfo.outputPath('discharge.png'), fullPage: true });

  const choosing = page.waitForEvent('filechooser');
  await main.getByRole('button', { name: 'Take a photo of the list' }).click();
  // A blank page: there are no names to read.
  const blank = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 2400;
    canvas.height = 1800;
    return canvas.toDataURL('image/png').split(',')[1]!;
  });
  await (await choosing).setFiles({ name: 'list.png', mimeType: 'image/png', buffer: Buffer.from(blank, 'base64') });

  const alert = main.getByRole('alert');
  await expect(alert).toContainText('We couldn’t read this photo');
  await expect(alert.getByRole('button', { name: 'Try another photo' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('discharge-unreadable.png'), fullPage: true });
  await alert.getByRole('button', { name: 'Type the names instead' }).click();

  const names = main.getByRole('textbox', { name: 'Names of the places, one per line' });
  await expect(names).toBeFocused();
  await names.fill('Westwood Post Acute\n\n  Sky1ine Hlth \nWestwood Post Acute');
  await main.getByRole('button', { name: 'Check these names' }).click();
  await expect(page).toHaveURL(/\/discharge\/check$/);
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('fcc:v1:discharge')!))).toEqual({
    names: [
      { raw_name: 'Westwood Post Acute', slug: null },
      { raw_name: 'Sky1ine Hlth', slug: null },
    ],
  });
  // Only the typed names leave the device.
  await expect(main.getByRole('heading', { level: 1, name: 'We found 2 names.' })).toBeVisible();
  expect(sent).toEqual([`POST ${baseURL}/api/discharge/match {"names":["Westwood Post Acute","Sky1ine Hlth"]}`]);

  // Coming back to add one more keeps the list.
  await page.goto('/discharge');
  await expect(names).toHaveValue('Westwood Post Acute\nSky1ine Hlth');

  // So does leaving before sending it.
  await names.fill('Westwood Post Acute\nVista Manor');
  await main.getByRole('link', { name: 'Urgent help' }).click();
  await expect(page).toHaveURL(/\/urgent$/);
  await page.goBack();
  await expect(names).toHaveValue('Westwood Post Acute\nVista Manor');
});
