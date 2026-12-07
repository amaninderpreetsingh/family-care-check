import { expect, type Page, test } from '@playwright/test';
import { expectNoHorizontalScroll } from '../helpers/layout';

const TILES = 'https://tiles.openfreemap.org';
const STYLE = { version: 8, sources: {}, layers: [{ id: 'land', type: 'background', paint: { 'background-color': 'beige' } }] };

const pins = (page: Page) => page.locator('.pin');
const pin = (page: Page, name: string) => page.getByRole('button', { name });
const card = (page: Page, number: number) => page.locator(`#results [data-card="${number}"]`);

async function showMap(page: Page, project: string) {
  if (project === 'phone') await page.getByRole('tab', { name: 'Map' }).click();
}

test('numbered pins and cards work together, and the map code waits for the map', async ({ page }, testInfo) => {
  const phone = testInfo.project.name === 'phone';
  const requests: string[] = [];
  const problems: string[] = [];
  page.on('request', (r) => requests.push(r.url()));
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  page.on('pageerror', (e) => problems.push(e.message));
  await page.route(`${TILES}/**`, (route) => route.fulfill({ json: STYLE }));

  await page.goto('/styleguide/map');
  await expect(card(page, 1)).toContainText('Example Crane Home');
  if (phone) {
    await page.waitForLoadState('networkidle');
    expect(requests.filter((url) => /maplibre|openfreemap/.test(url))).toEqual([]);
  }
  await showMap(page, testInfo.project.name);

  // Card 4 has no coordinates, so there is no pin 4.
  await expect(pins(page)).toHaveText(['1', '2', '3', '5']);
  expect(requests).toContain(`${TILES}/styles/liberty`);
  expect(requests.some((url) => url.includes('maplibre'))).toBe(true);
  await expect(page.getByRole('link', { name: 'OpenStreetMap' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'OpenFreeMap' })).toBeVisible();
  await expectNoHorizontalScroll(page);

  // Focus or hover on one lights up both.
  const second = pin(page, '2: Example Square, draft score 59');
  await second.focus();
  await expect(second).toHaveClass(/is-hot/);
  await expect(card(page, 2)).toHaveClass(/is-hot/);
  if (!phone) {
    await card(page, 1).hover();
    await expect(pins(page).first()).toHaveClass(/is-hot/);
    await pins(page).first().hover();
    await expect(card(page, 1)).toHaveClass(/is-hot/);
  }

  await second.press('Enter');
  const preview = page.locator('.map__preview');
  await expect(second).toHaveAttribute('aria-pressed', 'true');
  await expect(card(page, 2)).toHaveClass(/is-selected/);
  await expect(preview).toContainText('8 complaints upheld');
  await expect(preview.getByRole('link')).toHaveAttribute('href', '/facility/example-square');
  await page.screenshot({ path: testInfo.outputPath('map.png') });
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();
  await expect(second).toBeFocused();

  // Same address as number 2, but its pin can still be clicked.
  await pin(page, '5: Example Square Nursing, 4 Medicare stars').click();
  await expect(card(page, 5)).toHaveClass(/is-selected/);

  // Pins follow the filters and the new numbers, and the selection stays.
  await page.getByRole('button', { name: 'Nursing homes' }).click();
  await expect(pins(page)).toHaveText(['1']);
  await expect(pins(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(preview.locator('.map__preview-num')).toHaveText('1');

  const site = new URL(page.url()).origin;
  const outside = requests.filter((url) => url.startsWith('http') && !url.startsWith(site) && !url.startsWith(TILES));
  expect(outside, 'no Google, no other hosts').toEqual([]);
  expect(problems).toEqual([]);
});

test('says so when the map cannot load', async ({ page }, testInfo) => {
  await page.route(`${TILES}/**`, (route) => route.abort());
  await page.goto('/styleguide/map');
  await showMap(page, testInfo.project.name);
  await expect(page.getByText("We couldn't load the map.")).toBeVisible();
  await expect(pins(page)).toHaveCount(0);
});
