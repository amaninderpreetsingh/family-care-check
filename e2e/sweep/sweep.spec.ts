// Every page, on a phone and a desktop, in light and dark: status, axe, width, text size, contrast, targets, keyboard, links.
import AxeBuilder from '@axe-core/playwright';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { STATIC_ROUTES } from '../../src/lib/seo/static-routes';
import { expectControlContrast, expectReadableText } from '../helpers/contrast';
import { expectNoHorizontalScroll } from '../helpers/layout';
import { accessHeader, ADMIN, FILES, NO_FIXTURE, open, PUBLIC, type Route, unfold } from './routes';

declare global {
  interface Window {
    __focusStop?: () => { name: string; shown: boolean; done: boolean };
  }
}

// The header's and footer's links are the same everywhere, so each worker asks for a page once.
const pages = new Map<string, Promise<{ status: number; html: string }>>();
function fetchPage(request: APIRequestContext, path: string) {
  let found = pages.get(path);
  if (!found) {
    found = request.get(path).then(async (response) => ({ status: response.status(), html: await response.text() }));
    pages.set(path, found);
  }
  return found;
}

/** Fails on a link to a page, or to a part of one, that isn't there. */
async function expectLinksResolve(page: Page, request: APIRequestContext): Promise<void> {
  const hrefs = await page.locator('a[href]').evaluateAll((links) => [
    ...new Set((links as HTMLAnchorElement[]).filter((a) => a.origin === location.origin).map((a) => a.pathname + a.search + a.hash)),
  ]);
  const here = new URL(page.url());
  const dead: string[] = [];
  for (const href of hrefs) {
    const { pathname, search, hash } = new URL(href, here);
    const id = decodeURIComponent(hash.slice(1));
    if (pathname === here.pathname && search === here.search) {
      if (id && (await page.locator(`[id="${id}"]`).count()) === 0) dead.push(href);
      continue;
    }
    if (NO_FIXTURE.includes(pathname)) continue;
    const { status, html } = await fetchPage(request, pathname + search);
    if (status !== 200) dead.push(`${href}: ${status}`);
    else if (id && !html.includes(`id="${id}"`)) dead.push(`${href}: no such part`);
  }
  expect(dead, 'dead links').toEqual([]);
}

async function expectNoSeriousAxe(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).analyze();
  const bad = violations.filter(({ impact }) => impact === 'serious' || impact === 'critical');
  expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`), 'axe').toEqual([]);
}

/** Buttons and fields are at least 48px high. Ones inside a sentence may be smaller. */
async function expectBigTargets(page: Page): Promise<void> {
  const small = await page
    .locator('button, .btn, input:not([type=radio], [type=checkbox], [type=hidden]), select, textarea, summary, label.choice')
    .filter({ visible: true })
    .evaluateAll((controls) =>
      controls.flatMap((el) => {
        if (getComputedStyle(el).display === 'inline') return [];
        const { height, top, left } = el.getBoundingClientRect();
        if (top + scrollY < 0 || left < 0) return [];
        return height < 47.5 ? [`${el.tagName}.${el.className} "${el.textContent?.trim().slice(0, 30)}" is ${height}px`] : [];
      }),
    );
  expect(small, 'controls under 48px').toEqual([]);
}

/** Tab reaches the last control and shows each one it stops on. Dialogs keep focus, and Escape gives it back. */
async function expectKeyboardWorks(page: Page): Promise<void> {
  const last = page.locator('a[href], button:enabled').filter({ visible: true }).last();
  await last.evaluate((el) => el.setAttribute('data-test-last', ''));
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    scrollTo(0, 0);
    getSelection()?.removeAllRanges();
  });
  await page.evaluate(() => {
    window.__focusStop = () => {
      const el = document.activeElement!;
      const box = el.getBoundingClientRect();
      const shown = box.width > 0 && box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth;
      const name = `${el.tagName}#${el.id} "${el.textContent?.trim().slice(0, 30)}"`;
      return { name, shown: el === document.body || shown, done: el.hasAttribute('data-test-last') };
    };
  });
  // Straight to the browser: a trace copies the page around every Playwright call, and a big page has over 300 stops.
  const browser = await page.context().newCDPSession(page);
  const tab = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 };
  const unseen: string[] = [];
  let at = { name: 'the start', shown: true, done: false };
  for (let i = 0; i < 600 && !at.done; i++) {
    await browser.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...tab });
    await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', ...tab });
    const { result, exceptionDetails } = await browser.send('Runtime.evaluate', { expression: '__focusStop()', returnByValue: true });
    if (exceptionDetails) throw new Error(`Tab ${i + 1}: ${exceptionDetails.text}`);
    at = result.value as typeof at;
    if (!at.shown) unseen.push(at.name);
  }
  await browser.detach();
  expect(unseen, 'focus goes to something off screen').toEqual([]);
  expect(at.done, `Tab reaches the last control. Stuck at ${at.name}`).toBe(true);

  const ids = await page.locator('button[data-dialog]:visible').evaluateAll((buttons) => [...new Set(buttons.map((b) => (b as HTMLElement).dataset.dialog!))]);
  for (const id of ids) {
    const opener = page.locator(`button[data-dialog="${id}"]:visible`).first();
    const dialog = page.locator(`dialog[id="${id}"]`);
    await opener.focus();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeVisible();
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      // Between its last and first control, a native dialog lets focus go to the browser itself.
      const inside = await dialog.evaluate((el) => el.contains(document.activeElement) || document.activeElement === document.body);
      expect(inside, `focus stays in ${id}`).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
  }
}

/** Runs every check before failing, so one run lists everything wrong with the page. */
async function all(...checks: (() => Promise<void>)[]): Promise<void> {
  const problems: string[] = [];
  for (const run of checks) await run().catch((error: Error) => problems.push(error.message));
  expect(problems.join('\n\n')).toBe('');
}

async function check(page: Page, request: APIRequestContext, route: Route): Promise<void> {
  test.slow();
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  expect(await open(page, route), route.path).toBe(route.status ?? 200);
  await expect(page.locator('h1:visible')).toHaveCount(1);
  await unfold(page);
  await all(
    () => expectNoHorizontalScroll(page),
    () => expectLinksResolve(page, request),
    () => expectNoSeriousAxe(page),
    () => expectBigTargets(page),
    () => expectKeyboardWorks(page),
    () => expectReadableText(page, 'body', 4.5),
    () => expectControlContrast(page),
  );
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.reload();
  await page.waitForLoadState('networkidle');
  await unfold(page);
  await all(
    () => expectNoSeriousAxe(page),
    () => expectReadableText(page, 'body', 4.5),
    () => expectControlContrast(page),
  );
}

for (const route of PUBLIC) {
  test(`${route.path} works`, ({ page, request }) => check(page, request, route));
}

for (const route of ADMIN) {
  test(`${route.path} works for the owner only`, async ({ page, request, playwright, baseURL }) => {
    expect((await request.get(route.path)).status()).toBe(403);
    const headers = accessHeader();
    await page.setExtraHTTPHeaders(headers);
    const owner = await playwright.request.newContext({ baseURL: baseURL!, extraHTTPHeaders: headers });
    await check(page, owner, route);
    await owner.dispose();
  });
}

test('every file and every page in the sitemap answers 200', async ({ request }) => {
  for (const path of [...FILES, ...STATIC_ROUTES]) expect.soft((await request.get(path)).status(), path).toBe(200);
});
