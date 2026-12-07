// One step of "Share your experience": shows the saved answers, saves each change,
// and on Continue lists what needs fixing or goes to the next step.
import { share, type ShareDraft } from '../lib/store/session';

/** `field` is the id of the input to fix. Its message also shows in #<field>-error. */
export interface Problem {
  field: string;
  message: string;
}

export interface Answers {
  /** A field set to undefined is removed from the draft. */
  fields: Partial<ShareDraft>;
  problems: Problem[];
}

interface Step {
  /** Puts the draft on the page. Also runs when the Back button brings the page back. */
  fill: (draft: Partial<ShareDraft>) => void;
  read: () => Answers | Promise<Answers>;
  /** false: save only on Continue. */
  saveChanges?: boolean;
  /** Where Continue goes, when it isn't always the form's data-next. */
  next?: () => string;
}

export const $ = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;
export const form = document.querySelector<HTMLFormElement>('[data-share-form]')!;
const invalid = document.querySelector<HTMLElement>('[data-share-problems]')!;
const unsaved = document.querySelector<HTMLElement>('[data-share-unsaved]')!;

/** The chosen radio button's value. */
export const picked = (name: string) => form.querySelector<HTMLInputElement>(`[name="${name}"]:checked`)?.value;
export function pick(name: string, value: unknown) {
  for (const input of form.querySelectorAll<HTMLInputElement>(`[name="${name}"]`)) input.checked = input.value === String(value);
}

/** Adds this year and the 20 before it. The pages are built ahead, so their HTML can't know the year. */
export function addYears(select: HTMLSelectElement) {
  const now = new Date().getFullYear();
  for (let year = now; year >= now - 20; year--) select.add(new Option(String(year)));
}

export function showProblems(problems: Problem[]) {
  for (const el of form.querySelectorAll('[aria-invalid]')) el.removeAttribute('aria-invalid');
  for (const el of form.querySelectorAll<HTMLElement>('.field-error')) {
    const problem = problems.find(({ field }) => el.id === `${field}-error`);
    el.textContent = problem?.message ?? '';
    el.hidden = !problem;
  }
  const links = problems.map(({ field, message }) => {
    const input = $(field);
    if (input.type !== 'radio' && input.type !== 'checkbox') input.setAttribute('aria-invalid', 'true');
    const details = input.closest('details');
    if (details) details.open = true;
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = `#${field}`;
    link.textContent = message;
    item.append(link);
    return item;
  });
  invalid.querySelector('ul')!.replaceChildren(...links);
  invalid.hidden = problems.length === 0;
  unsaved.hidden = true;
  if (problems.length > 0) invalid.focus();
}

export function showUnsaved() {
  showProblems([]);
  unsaved.hidden = false;
  unsaved.focus();
}

type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

/** What was tapped or typed before the script loaded. Filling in the draft replaces it, so it is put back after. */
function earlyAnswers() {
  // After Back or a reload, it would be the browser's own copy of older answers.
  const [visit] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
  if (visit?.type !== 'navigate') return [];
  return [...form.querySelectorAll<Field>('input:not([type=file], [type=hidden]), textarea, select')].flatMap((field) => {
    const { value } = field;
    let changed: boolean;
    if (field instanceof HTMLSelectElement) changed = field.selectedIndex > 0 && !field.selectedOptions[0]!.defaultSelected;
    else if (field instanceof HTMLInputElement && /^(radio|checkbox)$/.test(field.type)) changed = field.checked && !field.defaultChecked;
    else changed = value !== field.defaultValue;
    return changed ? [{ field, value }] : [];
  });
}

function putBack(early: ReturnType<typeof earlyAnswers>) {
  for (const { field, value } of early) {
    if (field instanceof HTMLInputElement && /^(radio|checkbox)$/.test(field.type)) field.checked = true;
    else field.value = value;
  }
  // As if chosen now: the answers are saved, and fields that depend on them show.
  for (const { field } of early) for (const type of ['input', 'change']) field.dispatchEvent(new Event(type, { bubbles: true }));
}

export function shareStep({ fill, read, saveChanges = true, next = () => form.dataset.next! }: Step) {
  let busy = false;

  function show() {
    const draft = share.get();
    // Every later step is about the place chosen in step 1.
    if (!draft.facility && form.dataset.shareForm !== '1') location.replace('/share/facility');
    else fill(draft);
  }

  if (saveChanges) {
    form.addEventListener('change', async () => {
      share.update((await read()).fields);
    });
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    const { fields, problems } = await read();
    busy = false;
    if (problems.length > 0) showProblems(problems);
    else if (share.update(fields)) location.assign(next());
    else showUnsaved();
  });

  addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    showProblems([]);
    show();
  });

  const start = () => {
    const early = earlyAnswers();
    show();
    putBack(early);
    for (const button of form.querySelectorAll<HTMLButtonElement>('button[disabled]')) button.disabled = false;
  };
  // A page the browser loads ahead of time can have an older draft, so wait until it is opened.
  if ((document as Document & { prerendering?: boolean }).prerendering) {
    document.addEventListener('prerenderingchange', start, { once: true });
  } else start();
}
