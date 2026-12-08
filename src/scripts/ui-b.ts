// Accordions, dialogs, toasts and print, ported from mocks/app.js.
// Every motion follows a user action and takes its time from a --motion-* token.
// Those are 0 under reduced motion (device setting or the Aa panel's switch).

const root = document.documentElement;

function ms(token: string): number {
  const value = getComputedStyle(root).getPropertyValue(token).trim();
  return (parseFloat(value) || 0) * (value.endsWith('ms') ? 1 : 1000);
}

/* ---------- Accordions: open state is kept for the visit, per page ---------- */

const timers = new WeakMap<HTMLElement, number>();
const isOpen = (btn: Element) => btn.getAttribute('aria-expanded') === 'true';
const storeKey = (panelId: string) => `${location.pathname}|acc:${panelId}`;

function setAcc(btn: Element, open: boolean, animate: boolean) {
  const panel = document.getElementById(btn.getAttribute('aria-controls') ?? '');
  if (!panel || isOpen(btn) === open) return;
  btn.setAttribute('aria-expanded', String(open));
  btn.closest('.acc')?.classList.toggle('is-open', open);
  try {
    sessionStorage.setItem(storeKey(panel.id), open ? '1' : '0');
  } catch {
    // Storage is blocked: the section still opens, it just isn't remembered.
  }
  clearTimeout(timers.get(panel));
  const settle = () => {
    panel.hidden = !open;
    panel.style.height = '';
  };
  const duration = animate ? ms('--motion-duration-expand') : 0;
  if (duration === 0) {
    settle();
    return;
  }
  const from = panel.hidden ? 0 : panel.offsetHeight;
  panel.hidden = false;
  panel.style.height = `${from}px`;
  void panel.offsetHeight; // reflow, so the height change animates
  panel.style.height = `${open ? panel.scrollHeight : 0}px`;
  timers.set(panel, window.setTimeout(settle, duration + 20));
}

const accButtons = (all: HTMLElement) => [...document.querySelectorAll(`${all.dataset.accAll} .acc__btn`)];

function syncOpenAll() {
  document.querySelectorAll<HTMLElement>('[data-acc-all]').forEach((all) => {
    const allOpen = accButtons(all).every(isOpen);
    all.textContent = allOpen ? 'Close all sections' : 'Open all sections';
    all.setAttribute('aria-pressed', String(allOpen));
  });
}

/** Opens the accordion that "#id" points to. Returns its button, or null if it isn't one. */
function openAcc(hash: string, animate: boolean): HTMLElement | null {
  const acc = document.getElementById(hash.slice(1));
  const btn = acc?.matches('.acc') ? acc.querySelector<HTMLElement>('.acc__btn') : null;
  if (!btn) return null;
  setAcc(btn, true, animate);
  syncOpenAll();
  return btn;
}

/* ---------- Dialogs: native <dialog>, so the page behind is inert ---------- */

function openDialog(dialog: HTMLDialogElement, opener: HTMLElement) {
  if (dialog.open) return;
  // On closing, the browser gives focus back to what had it here. Safari doesn't focus a clicked button.
  opener.focus({ preventScroll: true });
  root.classList.add('is-dialog-open');
  dialog.showModal();
  dialog.querySelector<HTMLElement>('[autofocus], .dlg__title[tabindex]')?.focus();
}

function closeDialog(dialog: HTMLDialogElement) {
  if (!dialog.open || dialog.classList.contains('is-closing')) return;
  dialog.classList.add('is-closing');
  setTimeout(() => dialog.close(), ms('--motion-duration-dialog-out'));
}

const asDialog = (target: EventTarget | null | undefined) =>
  target instanceof HTMLDialogElement && target.matches('.dlg') ? target : null;

// cancel and close don't bubble, so listen on the way down.
document.addEventListener(
  'cancel',
  (e) => {
    const dialog = asDialog(e.target);
    if (!dialog) return;
    e.preventDefault(); // Esc: play the closing motion first
    closeDialog(dialog);
  },
  true,
);

// Clean up here, not in closeDialog: a second Esc closes a dialog without asking.
// Don't move focus here: this event comes late, when someone may already be on the next control.
document.addEventListener(
  'close',
  (e) => {
    const dialog = asDialog(e.target);
    if (!dialog) return;
    dialog.classList.remove('is-closing');
    if (!document.querySelector('dialog.dlg[open]')) root.classList.remove('is-dialog-open');
  },
  true,
);

/* ---------- Clicks (Enter and Space on a button arrive here too) ---------- */

document.addEventListener('click', (e) => {
  if (!(e.target instanceof Element)) return;
  const target = e.target;

  const accBtn = target.closest('.acc__btn');
  if (accBtn) {
    setAcc(accBtn, !isOpen(accBtn), true);
    syncOpenAll();
    return;
  }

  const all = target.closest<HTMLElement>('[data-acc-all]');
  if (all) {
    const buttons = accButtons(all);
    const open = !buttons.every(isOpen);
    buttons.forEach((btn) => setAcc(btn, open, true));
    syncOpenAll();
    return;
  }

  const opener = target.closest<HTMLElement>('[data-dialog]');
  if (opener) {
    const dialog = asDialog(document.getElementById(opener.dataset.dialog ?? ''));
    if (dialog) {
      e.preventDefault();
      openDialog(dialog, opener);
    }
    return;
  }

  // A click on the backdrop targets the dialog itself.
  const closing = asDialog(target) ?? asDialog(target.closest('[data-dialog-close]')?.closest('dialog'));
  if (closing) {
    closeDialog(closing);
    return;
  }

  const link = target.closest<HTMLElement>('[data-acc-open], a[href^="#"]');
  const hash = link?.dataset.accOpen ?? link?.getAttribute('href');
  const btn = hash ? openAcc(hash, true) : null;
  if (hash && btn) {
    e.preventDefault();
    history.pushState(null, '', hash);
    const still = ms('--motion-duration-expand') === 0;
    btn.closest('.acc')?.scrollIntoView({ behavior: still ? 'instant' : 'smooth', block: 'start' });
    btn.focus({ preventScroll: true });
  }
});

/* ---------- Toasts ---------- */

const TOAST_MS = 7000; // long enough to read slowly

function toast(message: string) {
  const region = document.querySelector('.toasts');
  if (!region) return;
  const el = document.createElement('div');
  el.className = 'toast';
  const text = document.createElement('p');
  text.className = 'toast__msg';
  text.textContent = message;
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'toast__close';
  dismiss.textContent = 'Dismiss';
  el.append(text, dismiss);
  region.append(el);
  void el.offsetHeight; // reflow, so it slides in
  el.classList.add('is-in');

  let cameFrom: EventTarget | null = null;
  dismiss.addEventListener('focus', (e) => {
    cameFrom = e.relatedTarget;
  });
  const remove = () => {
    // Don't drop keyboard users at the top of the page.
    if (document.activeElement === dismiss && cameFrom instanceof HTMLElement) cameFrom.focus({ preventScroll: true });
    el.classList.remove('is-in');
    setTimeout(() => el.remove(), ms('--motion-duration-quick'));
  };
  const expire = () => {
    // Never take it away while someone is on it.
    if (el.matches(':hover, :focus-within')) setTimeout(expire, 1000);
    else remove();
  };
  dismiss.addEventListener('click', remove);
  setTimeout(expire, TOAST_MS);
}

// Capture on window hears the event wherever it is dispatched, bubbling or not.
window.addEventListener(
  'fcc:toast',
  (e) => {
    const message = (e as CustomEvent<{ message?: string } | null>).detail?.message;
    if (message) toast(message);
  },
  true,
);

/* ---------- Print: open every "Show details", then put it back ---------- */

let closedBeforePrint: HTMLDetailsElement[] = [];
window.addEventListener('beforeprint', () => {
  closedBeforePrint = [...document.querySelectorAll<HTMLDetailsElement>('details:not([open])')];
  closedBeforePrint.forEach((d) => (d.open = true));
});
window.addEventListener('afterprint', () => {
  closedBeforePrint.forEach((d) => (d.open = false));
});

/* ---------- On load: restore this visit's sections, then the one in the URL ---------- */

document.querySelectorAll('.acc__btn').forEach((btn) => {
  try {
    const saved = sessionStorage.getItem(storeKey(btn.getAttribute('aria-controls') ?? ''));
    if (saved) setAcc(btn, saved === '1', false);
  } catch {
    // Storage is blocked: sections start closed.
  }
});
syncOpenAll();
if (location.hash) openAcc(location.hash, false);
