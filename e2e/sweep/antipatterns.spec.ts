// No page may look like a lead-gen site or an AI template, or show a placement that a facility paid for.
import { expect, type Page, test } from '@playwright/test';
import { accessHeader, ADMIN, open, PUBLIC, unfold } from './routes';

/** The only pages with affiliate links. They are always disclosed there. */
const AFFILIATE = ['/discharge/going-home', '/guides/preventing-falls'];

/** What is wrong with the page, hidden parts included. */
const findPatterns = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const LEAD_GEN =
      /\b(get|see|request|unlock) (the |my |your )?(pricing|prices|costs|a (free )?quote|info|brochure)\b(?! in writing)|\b(talk|speak) (to|with) (an?|our) (\w+ )?(advisor|expert|specialist)|\bcheck availability\b|\b(act now|limited time|hurry)\b|\bonly \d+ (beds?|rooms?|spots?) left\b/i;
    const PAID = /^(ad|ads|advertisement|sponsored|promoted|featured|paid placement|preferred partner|partner|top pick)\b/i;
    const PHONE = /\b(phone|mobile|cell|tel)\b/i;
    const found = new Set<string>();
    const say = (what: string, el: Element) => found.add(`${what}: ${el.tagName.toLowerCase()}.${el.getAttribute('class') ?? ''} "${(el.textContent ?? '').trim().slice(0, 40)}"`);

    for (const el of [document.documentElement, document.body, ...document.body.querySelectorAll('*')]) {
      if (el.matches('script, style, noscript, template') || el.closest('svg')) continue;
      const own = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join(' ').replace(/\s+/g, ' ').trim();
      const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      const styles = [getComputedStyle(el), getComputedStyle(el, '::before'), getComputedStyle(el, '::after')];
      const drawn = own + styles.slice(1).map(({ content }) => (content.startsWith('"') ? content : '')).join('');

      if (styles.some((s) => `${s.backgroundImage}${s.maskImage}`.includes('gradient('))) say('gradient', el);
      if (/\b(inter|geist|fraunces)\b/i.test(styles[0]!.fontFamily.replace(/inter-?tight/i, 'inter'))) say('font', el);
      if (/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(drawn.replace(/[©®™]/g, ''))) say('emoji', el);
      if (own && styles[0]!.textTransform === 'uppercase') say('capitals', el);
      if (/^[A-Z][A-Z&’' -]* [A-Z&’' -]{3,}$/.test(own)) say('capitals', el);
      if (PAID.test(own) && own.length < 30) say('paid placement', el);
      if (el.matches('a, button, summary, [role=button], input[type=submit], h1, h2, h3, label') && LEAD_GEN.test(text)) say('lead-gen wording', el);
      if (el.matches('a, button, summary, [role=button]') && /[→➔➜➝›»⟶]|->/.test(text + drawn)) say('arrow', el);
      if (el.matches('input:not([type=radio], [type=checkbox], [type=hidden]), textarea')) {
        const field = el as HTMLInputElement;
        const label = [...(field.labels ?? [])].map((l) => l.textContent).join(' ');
        const names = `${field.name} ${field.id} ${field.autocomplete} ${field.placeholder} ${field.ariaLabel ?? ''} ${label}`.replace(/[-_]/g, ' ');
        if (field.type === 'tel' || PHONE.test(names)) say(`phone field ${field.id}`, el);
      }
    }
    return [...found];
  });

const affiliateLinks = (page: Page) => page.locator('a[rel~="sponsored"], a[href*="amazon."], a[href*="amzn.to"]').count();

for (const route of PUBLIC) {
  test(`${route.path} has no banned patterns`, async ({ page }) => {
    await open(page, route);
    await unfold(page);
    expect(await findPatterns(page)).toEqual([]);
    if (!AFFILIATE.includes(route.path)) expect(await affiliateLinks(page), 'affiliate links').toBe(0);
  });
}

test('admin pages have no banned patterns', async ({ page }) => {
  await page.setExtraHTTPHeaders(accessHeader());
  for (const route of ADMIN) {
    await open(page, route);
    expect.soft(await findPatterns(page), route.path).toEqual([]);
  }
});

const BANNED = {
  'phone field': '<form><label for="p">Your phone number</label><input id="p"></form>',
  'lead-gen wording': '<a class="btn" href="/">Get pricing</a>',
  arrow: '<button>Next →</button>',
  gradient: '<div style="background: linear-gradient(red, blue)">x</div>',
  font: '<p style="font-family: Inter, sans-serif">x</p>',
  emoji: '<p>🏠 Homes</p>',
  capitals: '<p style="text-transform: uppercase">How it works</p>',
  'paid placement': '<span class="badge">Sponsored</span>',
};

test('the check itself finds each banned pattern', async ({ page }) => {
  for (const [what, html] of Object.entries(BANNED)) {
    await page.setContent(html);
    expect.soft((await findPatterns(page)).join(), what).toContain(what);
  }
  await page.setContent('<body style="background: linear-gradient(red, blue)">x</body>');
  expect(await findPatterns(page)).toEqual(['gradient: body. "x"']);
  await page.setContent('<p>HICAP is free. No facility pays us.</p><a href="tel:+18004340222">1-800-434-0222</a><label>City<input name="q"></label>');
  expect(await findPatterns(page)).toEqual([]);
});
