// Header behaviour on every page, ported from mocks/app.js: menu, Aa panel
// (text size, colors, motion), read aloud, and focus for links within the page.

export {}; // a module, so its names stay its own

const root = document.documentElement;
const deviceReduced = matchMedia('(prefers-reduced-motion: reduce)');
const deviceDark = matchMedia('(prefers-color-scheme: dark)');
const all = (selector: string) => document.querySelectorAll<HTMLElement>(selector);

function ms(token: string): number {
  const value = getComputedStyle(root).getPropertyValue(token).trim();
  return (parseFloat(value) || 0) * (value.endsWith('ms') ? 1 : 1000);
}

/* ---------- Menu and Aa panel: a button that opens a panel ---------- */

interface Disclosure {
  btn: HTMLElement;
  panel: HTMLElement;
  isOpen(): boolean;
  set(open: boolean): void;
}

const disclosures: Disclosure[] = [];

function disclosure(selector: string, closeToken: string, onOpen?: (panel: HTMLElement) => void): Disclosure | null {
  const btn = document.querySelector<HTMLElement>(selector);
  const panel = document.getElementById(btn?.getAttribute('aria-controls') ?? '');
  if (!btn || !panel) return null;
  let timer = 0;
  const self: Disclosure = {
    btn,
    panel,
    isOpen: () => btn.getAttribute('aria-expanded') === 'true',
    set(open) {
      if (open === self.isOpen()) return;
      clearTimeout(timer);
      btn.setAttribute('aria-expanded', String(open));
      if (open) {
        disclosures.forEach((other) => other !== self && other.set(false));
        panel.hidden = false;
        void panel.offsetHeight; // reflow, so it slides open
        panel.classList.add('is-open');
        onOpen?.(panel);
      } else {
        panel.classList.remove('is-open');
        timer = window.setTimeout(() => (panel.hidden = true), ms(closeToken));
      }
    },
  };
  btn.addEventListener('click', () => self.set(!self.isOpen()));
  disclosures.push(self);
  return self;
}

disclosure('[data-menu-toggle]', '--motion-duration-menu', (panel) => panel.querySelector('a')?.focus({ preventScroll: true }));
const display = disclosure('[data-disp-toggle]', '--motion-duration-quick');

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const open = disclosures.find((d) => d.isOpen());
  if (!open) return;
  open.set(false);
  open.btn.focus();
});

// The Aa panel covers the page, so it closes when a click or the Tab key leaves it.
const outside = (target: EventTarget | null) => target instanceof Element && !target.closest('.disp');
document.addEventListener('click', (e) => {
  if (outside(e.target)) display?.set(false);
});
display?.panel.addEventListener('focusout', (e) => {
  if (outside(e.relatedTarget)) display.set(false);
});

/* ---------- Text size, colors, motion: remembered on this device ---------- */

// public/head.js reads the same keys before the first paint.
const KEYS = { size: 'site-text-size', theme: 'site-theme', motion: 'site-motion' } as const;
const choice = { size: '100', theme: 'auto', motion: 'on' };

function load() {
  try {
    const size = localStorage.getItem(KEYS.size);
    const theme = localStorage.getItem(KEYS.theme);
    choice.size = size === '125' || size === '150' ? size : '100';
    choice.theme = theme === 'light' || theme === 'dark' ? theme : 'auto';
    choice.motion = localStorage.getItem(KEYS.motion) === 'reduce' ? 'reduce' : 'on';
  } catch {
    // Storage is blocked: choices last until the next page.
  }
}

const press = (attribute: string, value: string) =>
  all(`[${attribute}]`).forEach((b) => b.setAttribute('aria-pressed', String(b.getAttribute(attribute) === value)));

function apply() {
  root.style.fontSize = choice.size === '100' ? '' : `${choice.size}%`;
  const dark = choice.theme === 'dark' || (choice.theme === 'auto' && deviceDark.matches);
  if (dark) root.setAttribute('data-theme', 'dark');
  else root.removeAttribute('data-theme');
  if (choice.motion === 'reduce') root.setAttribute('data-motion', 'reduce');
  else root.removeAttribute('data-motion');
  press('data-text-size', choice.size);
  press('data-theme-set', choice.theme);
  press('data-motion-set', deviceReduced.matches ? 'reduce' : choice.motion);
  all('[data-motion-note]').forEach((note) => (note.hidden = !deviceReduced.matches));
}

function choose(key: keyof typeof choice, attribute: string) {
  all(`[${attribute}]`).forEach((b) =>
    b.addEventListener('click', () => {
      choice[key] = b.getAttribute(attribute) ?? choice[key];
      try {
        localStorage.setItem(KEYS[key], choice[key]);
      } catch {
        // Storage is blocked: it still applies to this page.
      }
      // Not the mocks' view transition: the header takes no clicks while one runs, so a quick second click was lost.
      apply();
    }),
  );
}

choose('size', 'data-text-size');
choose('theme', 'data-theme-set');
choose('motion', 'data-motion-set');

function refresh() {
  load();
  apply();
}
refresh();
deviceDark.addEventListener('change', apply);
deviceReduced.addEventListener('change', apply);
// A page kept for the Back button, prerendered, or open in another tab can be older than the last choice.
window.addEventListener('pageshow', (e) => {
  if (e.persisted) refresh();
});
document.addEventListener('prerenderingchange', refresh);
window.addEventListener('storage', refresh);

/* ---------- Read aloud ---------- */

const BLOCKS = 'h1, h2, h3, h4, p, li, dt, dd, caption, th, td, summary, legend, label';
// Chrome goes silent partway through a long utterance, so speak in short pieces.
const MAX_CHARS = 200;

// Holding the queue also keeps the browser from dropping utterances before they end.
let queue: SpeechSynthesisUtterance[] = [];

function pieces(text: string): string[] {
  const out: string[] = [];
  let piece = '';
  const add = (part: string) => {
    if (piece && piece.length + part.length + 1 > MAX_CHARS) {
      out.push(piece);
      piece = '';
    }
    piece = piece ? `${piece} ${part}` : part;
  };
  // No lookbehind here: Safari before 16.4 would reject the whole script.
  for (const match of text.match(/.+?(?:[.!?](?= )|$)/g) ?? []) {
    const sentence = match.trim();
    if (sentence.length <= MAX_CHARS) add(sentence);
    else sentence.split(' ').forEach(add);
  }
  if (piece) out.push(piece);
  return out;
}

function mainText(): string[] {
  return [...all(`main :is(${BLOCKS})`)].flatMap((el) => {
    if (el.closest('.no-read, [hidden], details:not([open]) > :not(summary)')) return [];
    if (!el.getClientRects().length) return []; // not shown, e.g. in a closed dialog
    if (el.parentElement?.closest('p, li, dd, td, th, label, summary')) return []; // read with its parent
    const text = el.innerText.replace(/\s+/g, ' ').trim();
    return text ? pieces(text) : [];
  });
}

function showReading(on: boolean, status: string) {
  all('[data-read-aloud]').forEach((b) => b.setAttribute('aria-pressed', String(on)));
  all('[data-read-label]').forEach((label) => (label.textContent = on ? 'Stop reading' : 'Read aloud'));
  all('[data-read-status]').forEach((el) => (el.textContent = status));
}

function stopReading() {
  if (!queue.length) return;
  queue = [];
  speechSynthesis.cancel();
  showReading(false, '');
}

function startReading() {
  if (!('speechSynthesis' in window)) {
    showReading(false, 'Your browser cannot read pages aloud. Try Chrome, Edge or Safari, or call 1-800-434-0222 to talk to a person.');
    return;
  }
  const mine = mainText().map((text) => {
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'en-US';
    utterance.rate = 0.9;
    return utterance;
  });
  const last = mine.at(-1);
  if (!last) return;
  // Stopping also ends the last utterance, maybe after a new reading has begun.
  last.onend = last.onerror = () => {
    if (queue === mine) stopReading();
  };
  speechSynthesis.cancel();
  queue = mine;
  showReading(true, 'Reading this page aloud. Press Stop reading at any time.');
  mine.forEach((utterance) => speechSynthesis.speak(utterance));
}

all('[data-read-aloud]').forEach((b) => b.addEventListener('click', () => (queue.length ? stopReading() : startReading())));
window.addEventListener('pagehide', stopReading);

/* ---------- Links within the page: focus follows the scroll ---------- */

document.addEventListener('click', (e) => {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; // new tab, new window, download
  const link = e.target instanceof Element ? e.target.closest('a[href^="#"]') : null;
  // ui-b.ts handles links to dialogs and accordions.
  if (!link || link.matches('[data-dialog], [data-acc-open]')) return;
  const target = document.getElementById(link.getAttribute('href')?.slice(1) ?? '');
  if (!target || target.matches('.acc')) return;
  // <main>, form fields and headings take the focus themselves; a section gives it to its heading.
  const own = target.tabIndex >= 0 || target.matches('[tabindex], h1, h2, h3');
  const place = own ? target : (target.querySelector<HTMLElement>('h2, h3') ?? target);
  if (place.tabIndex < 0) place.setAttribute('tabindex', '-1');
  // Jump here, not in the browser: its own jump can come late and clear the focus.
  e.preventDefault();
  const hash = `#${target.id}`;
  if (location.hash !== hash) history.pushState(null, '', hash);
  target.scrollIntoView(); // smooth or not: CSS decides
  place.focus({ preventScroll: true });
});
