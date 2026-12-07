// "On this page", ported from mocks/app.js: marks the section being read, and opens the phone menu.
// chrome.ts handles the links themselves: it scrolls, then moves the focus to the section's heading.

export {}; // a module, so its names stay its own

/* ---------- Scroll-spy ---------- */

const links = [...document.querySelectorAll<HTMLAnchorElement>('[data-spy-nav] a')];
const label = document.querySelector('[data-spy-label]');
const sections = links.flatMap((link) => document.getElementById(link.hash.slice(1)) ?? []);
let current = '';

function spy() {
  // The last section whose top has passed 35% of the screen.
  const line = window.innerHeight * 0.35;
  const id = (sections.findLast((s) => s.getBoundingClientRect().top <= line) ?? sections[0])?.id;
  if (!id || id === current) return;
  current = id;
  links.forEach((link) => {
    if (link.hash !== `#${id}`) {
      link.removeAttribute('aria-current');
      return;
    }
    link.setAttribute('aria-current', 'true');
    if (label) label.textContent = link.textContent;
  });
}

window.addEventListener('scroll', spy, { passive: true });
window.addEventListener('resize', spy);
spy();

/* ---------- Phone menu ---------- */

const btn = document.querySelector<HTMLElement>('[data-jump-toggle]');
const menu = document.getElementById('jump-menu');

if (btn && menu) {
  const isOpen = () => btn.getAttribute('aria-expanded') === 'true';
  const set = (open: boolean) => {
    if (open === isOpen()) return;
    btn.setAttribute('aria-expanded', String(open));
    if (open) {
      menu.hidden = false;
      void menu.offsetHeight; // reflow, so it fades in
    }
    menu.classList.toggle('is-open', open);
    // Closing is instant: a fading menu would cover the heading that was just jumped to.
    if (!open) menu.hidden = true;
  };

  btn.addEventListener('click', () => set(!isOpen()));
  menu.addEventListener('click', (e) => {
    if (e.target instanceof Element && e.target.closest('a')) set(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !isOpen()) return;
    set(false);
    btn.focus();
  });
  // It covers the page, so it closes when a click or the Tab key leaves it.
  const outside = (target: EventTarget | null) => target instanceof Element && !target.closest('.jump');
  document.addEventListener('click', (e) => {
    if (outside(e.target)) set(false);
  });
  menu.addEventListener('focusout', (e) => {
    if (outside(e.relatedTarget)) set(false);
  });
}
