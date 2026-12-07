// Compare buttons, the compare tray and segmented controls.
import { clearCompare, readCompare, toggleCompare } from './compare-store.ts';

/* Compare. Any <button data-compare="slug" data-compare-name="Name" aria-pressed="false">
   works, including ones added later: dispatch `fcc:compare` on document after adding them. */
function syncCompare() {
  const slugs = readCompare();
  document.querySelectorAll<HTMLButtonElement>('[data-compare]').forEach((b) => {
    b.disabled = false; // off in the HTML: before this script, a tap would do nothing
    const on = slugs.includes(b.dataset.compare ?? '');
    b.setAttribute('aria-pressed', String(on));
    const label = b.querySelector('[data-compare-label]');
    if (label) label.textContent = on ? 'Added to compare' : 'Add to compare';
  });
  document.querySelectorAll('[data-compare-count]').forEach((c) => {
    c.textContent = String(slugs.length);
  });
  document.querySelectorAll<HTMLAnchorElement>('[data-compare-link]').forEach((a) => {
    a.href = slugs.length ? `/compare?f=${slugs.join(',')}` : '/compare';
  });
  document.querySelectorAll('.tray').forEach((t) => t.classList.toggle('is-shown', slugs.length > 0));
}

document.addEventListener('click', (e) => {
  if (!(e.target instanceof Element)) return;
  const b = e.target.closest<HTMLElement>('[data-compare]');
  if (b?.dataset.compare) toggleCompare(b.dataset.compare, b.dataset.compareName ?? 'Place');
  if (e.target.closest('[data-compare-clear]')) {
    clearCompare();
    // The tray hides, so keep keyboard users on the page.
    document.querySelector<HTMLElement>('[data-compare]')?.focus({ preventScroll: true });
  }
});
document.addEventListener('fcc:compare', syncCompare);
window.addEventListener('storage', syncCompare); // another tab
window.addEventListener('pageshow', syncCompare); // back button
syncCompare();

/* Segmented controls. Arrow keys move; the indicator slides under the selected tab.
   Choosing a tab shows its panel and sends a bubbling `fcc:seg` {key, dir} from the control. */
const tabsOf = (seg: HTMLElement) => [...seg.querySelectorAll<HTMLElement>('[role="tab"]')];

function placeIndicator(seg: HTMLElement) {
  const ind = seg.querySelector<HTMLElement>('.seg__ind');
  const tab = seg.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
  if (!ind || !tab) return;
  ind.style.setProperty('--seg-x', `${tab.offsetLeft}px`);
  ind.style.setProperty('--seg-y', `${tab.offsetTop}px`);
  ind.style.setProperty('--seg-w', `${tab.offsetWidth}px`);
  ind.style.setProperty('--seg-h', `${tab.offsetHeight}px`);
}

function showTab(seg: HTMLElement, tab: HTMLElement) {
  for (const t of tabsOf(seg)) {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    const panel = document.getElementById(t.getAttribute('aria-controls') ?? '');
    // data-panels="class": .is-off lets the page hide a panel on narrow screens only.
    if (panel && seg.dataset.panels === 'class') panel.classList.toggle('is-off', !on);
    else if (panel) panel.hidden = !on;
  }
  placeIndicator(seg);
}

function choose(seg: HTMLElement, tab: HTMLElement) {
  showTab(seg, tab);
  seg.dispatchEvent(
    new CustomEvent('fcc:seg', { bubbles: true, detail: { key: tab.dataset.key, dir: tab.dataset.dir } }),
  );
}

// Re-measure when text size or layout changes.
const resized = new ResizeObserver((entries) => {
  for (const seg of new Set(entries.map((e) => e.target.closest<HTMLElement>('.seg')))) {
    if (seg) placeIndicator(seg);
  }
});

document.querySelectorAll<HTMLElement>('.seg').forEach((seg) => {
  const tabs = tabsOf(seg);
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => choose(seg, tab));
    tab.addEventListener('keydown', (e) => {
      const moves: Record<string, number> = {
        ArrowRight: i + 1,
        ArrowDown: i + 1,
        ArrowLeft: i - 1,
        ArrowUp: i - 1,
        Home: 0,
        End: tabs.length - 1,
      };
      const move = moves[e.key];
      const next = move === undefined ? undefined : tabs[(move + tabs.length) % tabs.length];
      if (!next) return;
      e.preventDefault();
      choose(seg, next);
      next.focus();
    });
    resized.observe(tab);
  });
  const selected = tabs.find((t) => t.getAttribute('aria-selected') === 'true');
  if (selected) showTab(seg, selected);
  seg.classList.add('is-ready');
});
