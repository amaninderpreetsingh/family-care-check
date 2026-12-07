import { expect, type Locator, type Page } from '@playwright/test';

// Ported from design/system/_test/contrast.js. Background images are ignored:
// text is measured against the nearest background colours behind it. So is opacity.

declare global {
  interface Window {
    __contrast?: (el: Element, pseudo?: string) => number;
  }
}

/** Adds the measuring function, and makes "visited" testable: browsers hide :visited
 * colours from scripts, so those rules are switched to a data attribute. */
async function install(page: Page): Promise<void> {
  // Colours change at once instead of fading.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => {
    if (window.__contrast) return;

    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    type Rgba = [r: number, g: number, b: number, a: number];
    const rgba = (color: string): Rgba => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = [...ctx.getImageData(0, 0, 1, 1).data] as Rgba;
      return [r, g, b, a / 255];
    };
    const over = (top: Rgba, under: Rgba): Rgba => {
      const mix = (t: number, u: number): number => t * top[3] + u * (1 - top[3]);
      return [mix(top[0], under[0]), mix(top[1], under[1]), mix(top[2], under[2]), 1];
    };
    const linear = (channel: number): number => {
      const v = channel / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    const luminance = ([r, g, b]: Rgba): number =>
      0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
    const background = (el: Element): Rgba => {
      const color = rgba(getComputedStyle(el).backgroundColor);
      if (el.getAttribute('data-test-link') !== 'visited') return color;
      // As in browsers: :visited can change a background's colour, but not make it more or less see-through.
      el.setAttribute('data-test-link', 'new');
      const unvisited = rgba(getComputedStyle(el).backgroundColor);
      el.setAttribute('data-test-link', 'visited');
      return color[3] === 0 ? unvisited : [color[0], color[1], color[2], unvisited[3]];
    };
    window.__contrast = (el, pseudo) => {
      const layers: Rgba[] = [];
      for (let e: Element | null = el; e; e = e.parentElement) {
        const color = background(e);
        layers.push(color);
        if (color[3] === 1) break;
      }
      const bg = layers.reduceRight<Rgba>((under, top) => over(top, under), [255, 255, 255, 1]);
      const textLum = luminance(over(rgba(getComputedStyle(el, pseudo).color), bg));
      const bgLum = luminance(bg);
      const ratio = (Math.max(textLum, bgLum) + 0.05) / (Math.min(textLum, bgLum) + 0.05);
      return Math.floor(ratio * 100) / 100;
    };

    const rewrite = (rules: CSSRuleList): void => {
      for (const rule of rules) {
        if (rule instanceof CSSStyleRule && /:(visited|link)\b/.test(rule.selectorText)) {
          rule.selectorText = rule.selectorText
            .replace(/:visited\b/g, '[data-test-link="visited"]')
            .replace(/:link\b/g, '[data-test-link="new"]');
        }
        if ('cssRules' in rule) rewrite(rule.cssRules as CSSRuleList);
      }
    };
    for (const sheet of document.styleSheets) {
      // Another site's stylesheet (the Google box) can't be read.
      if (!sheet.href || new URL(sheet.href).origin === location.origin) rewrite(sheet.cssRules);
    }
    for (const a of document.querySelectorAll('a[href]')) a.setAttribute('data-test-link', 'new');

    // Pressing a control must not follow links, open pickers or start a drag.
    for (const type of ['mousedown', 'click']) {
      window.addEventListener(
        type,
        (e) => {
          e.preventDefault();
          e.stopImmediatePropagation();
        },
        true,
      );
    }
  });
}

/** The lowest contrast of any text in a control, including text in its child elements. */
async function measure(control: Locator): Promise<{ label: string; ratio: number }> {
  return control.evaluate((el) => {
    const hasText = (e: Element): boolean =>
      [...e.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()) &&
      e.checkVisibility() &&
      !e.closest('.sr-only, .visually-hidden');
    const parts = el.matches('input, select, textarea') ? [] : [...el.querySelectorAll('*')].filter(hasText);
    const ratios = [el, ...parts].map((e) => window.__contrast!(e));
    if (el.matches(':placeholder-shown')) ratios.push(window.__contrast!(el, '::placeholder'));
    const name = (el.textContent || el.id).trim().replace(/\s+/g, ' ').slice(0, 40);
    return { label: `${el.tagName.toLowerCase()}.${el.className} "${name}"`, ratio: Math.min(...ratios) };
  });
}

/**
 * Fails if a visible link, button or field has text contrast below `min` at rest, on hover,
 * while pressed or with keyboard focus. Links are checked both new and visited.
 * Call it last: clicks on the page stop working afterwards.
 */
export async function expectControlContrast(page: Page, include = 'body', min = 4.5): Promise<void> {
  await install(page);
  const controls = await page
    .locator(include)
    .locator('a[href], button, input:not([type=radio], [type=checkbox], [type=hidden]), select, textarea, summary, label:has(input)')
    .filter({ visible: true })
    .all();
  expect(controls.length, `controls found in ${include}`).toBeGreaterThan(0);
  const low: string[] = [];
  // After a key press, focus set by script shows the keyboard focus style.
  await page.keyboard.press('Tab');

  for (const pass of ['focus', 'mouse']) {
    for (const control of controls) {
      const { disabled, isLink, isLabel, offScreen } = await control.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return {
          disabled: el.matches(':disabled'),
          isLink: el.matches('a[href]'),
          isLabel: el.matches('label'),
          offScreen: box.bottom + scrollY <= 0 || box.right + scrollX <= 0,
        };
      });
      // A skip link is off screen until it has focus, so the mouse can't reach it.
      if (disabled || (pass === 'focus' ? isLabel : offScreen)) continue;
      for (const link of isLink ? ['new', 'visited'] : ['']) {
        if (link) await control.evaluate((el, value) => el.setAttribute('data-test-link', value), link);
        const check = async (state: string): Promise<void> => {
          const { label, ratio } = await measure(control);
          if (ratio < min) low.push(`${label} ${link} ${state}: ${ratio}`);
        };
        if (pass === 'focus') {
          await control.focus();
          expect(await control.evaluate((el) => el.matches(':focus-visible')), 'keyboard focus style is on').toBe(true);
          await check('focus');
          await control.blur();
          continue;
        }
        await page.mouse.move(0, 0);
        await check('rest');
        await control.hover({ timeout: 5_000 });
        await check('hover');
        await page.mouse.down();
        await check('active');
        await page.mouse.up();
      }
    }
  }
  expect(low, `controls below ${min}:1`).toEqual([]);
}

/** Fails if visible text outside controls is below `min` contrast, or any visible text is under 15px. */
export async function expectReadableText(page: Page, include = 'body', min = 7): Promise<void> {
  await install(page);
  const bad = await page.locator(include).evaluate((root, minRatio) => {
    const found = new Set<string>();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement;
      const text = walker.currentNode.textContent?.trim();
      if (!text || !el || el.closest('script, style, .sr-only, .visually-hidden')) continue;
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const size = parseFloat(getComputedStyle(el).fontSize);
      // Size 0 hides a label that ::after replaces ("Hide details").
      if (size > 0 && size < 15) found.add(`"${text.slice(0, 40)}" is ${size}px`);
      if (el.closest('a, button, select, textarea, summary')) continue;
      const ratio = window.__contrast!(el);
      if (ratio < minRatio) found.add(`"${text.slice(0, 40)}" is ${ratio}:1`);
    }
    for (const el of root.querySelectorAll('input, select, textarea')) {
      const size = parseFloat(getComputedStyle(el).fontSize);
      if (el.checkVisibility() && !el.matches('[type=radio], [type=checkbox]') && size < 15) found.add(`${el.tagName} ${el.id} is ${size}px`);
    }
    return [...found];
  }, min);
  expect(bad, 'hard-to-read text').toEqual([]);
}
