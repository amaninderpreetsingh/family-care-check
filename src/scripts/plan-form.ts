// A planner question: shows the saved answer, saves each change, and checks the answer on Continue.
import type { PlanAnswers } from '../lib/plan/types';
import { zipState } from '../lib/search/geo';
import type { Resolved } from '../lib/search/resolve';
import { plan } from '../lib/store/session';

type Where = PlanAnswers['where'];

const LOOKUP_MS = 5000;

const form = document.querySelector<HTMLFormElement>('[data-plan-form]')!;
const step = form.dataset.planForm as keyof PlanAnswers;
const inputs = [...form.querySelectorAll('input')];
const zipInput = form.querySelector<HTMLInputElement>('[name="zip"]');
const invalid = document.querySelector<HTMLElement>('[data-plan-error]');
const invalidText = document.querySelector<HTMLElement>('#q-error');
const unsaved = document.querySelector<HTMLElement>('[data-plan-unsaved]')!;
const described = form.querySelector('[data-describe]')!;
const hint = described.getAttribute('aria-describedby');
/** Tapped or typed before this script loaded. After Back or a reload, it would be the browser's own copy of older answers. */
const fresh = (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'navigate';
const early = inputs.filter((input) => fresh &&  (input === zipInput ? input.value !== '' : input.checked && !input.defaultChecked));
const earlyZip = zipInput?.value;
let busy = false;

function showProblem(problem: HTMLElement | null) {
  const bad = problem !== null && problem === invalid;
  if (invalid) invalid.hidden = !bad;
  if (invalidText) invalidText.hidden = !bad;
  if (bad) zipInput?.setAttribute('aria-invalid', 'true');
  else zipInput?.removeAttribute('aria-invalid');
  const ids = [hint, bad && 'q-error'].filter(Boolean).join(' ');
  if (ids) described.setAttribute('aria-describedby', ids);
  else described.removeAttribute('aria-describedby');
  unsaved.hidden = problem !== unsaved;
  problem?.focus();
}

/** Puts the saved answer on the page. */
function fill() {
  const answers = plan.get();
  const { where } = answers;
  if (zipInput) {
    if (where) {
      zipInput.value = where.zip;
      for (const input of inputs) if (input.type === 'radio') input.checked = Number(input.value) === where.max_miles;
    }
  } else {
    const picked: unknown[] = [answers[step]].flat();
    for (const input of inputs) input.checked = picked.includes(input.value);
  }
  for (const el of document.querySelectorAll<HTMLElement>('[data-me]')) {
    const now = el.textContent;
    const them = (el.dataset.them ??= now);
    el.textContent = answers.who === 'me' ? el.dataset.me! : them;
    document.title = document.title.replace(now, el.textContent);
  }
}

function readWhere(): Where | null {
  const data = new FormData(form);
  const zip = /^(\d{5})(-?\d{4})?$/.exec(String(data.get('zip')).trim())?.[1];
  if (!zip || !zipState(zip)) return null;
  const old = plan.get().where;
  const { lat, lng, county } = old?.zip === zip ? old : { lat: null, lng: null, county: null };
  return { zip, max_miles: Number(data.get('max_miles')) as Where['max_miles'], lat, lng, county };
}

/** The answer on the page, or null if it isn't valid. */
function read(): Partial<PlanAnswers> | null {
  if (zipInput) {
    const where = readWhere();
    return where && { where };
  }
  const picked = inputs.filter((input) => input.checked).map((input) => input.value);
  if (inputs[0]!.type === 'checkbox') return { [step]: picked };
  return picked.length > 0 ? { [step]: picked[0] } : null;
}

/** Adds the county and the point on the map. The plan still works without them. */
async function locate(where: Where): Promise<Where> {
  if (where.lat !== null) return where;
  try {
    const response = await fetch(`/api/search/resolve?q=${where.zip}`, { signal: AbortSignal.timeout(LOOKUP_MS) });
    if (!response.ok) return where;
    const { lat, lng, county } = (await response.json()) as Resolved;
    return { ...where, lat, lng, county };
  } catch {
    return where;
  }
}

function save() {
  const answer = read();
  if (answer) plan.update(answer);
}

/** A change made while the ZIP code is looked up would be lost. */
function lock(on: boolean) {
  busy = on;
  if (!zipInput) return;
  for (const input of inputs) {
    if (input === zipInput) input.readOnly = on;
    else input.disabled = on;
  }
}

// Saved here too, so Back keeps an answer.
form.addEventListener('change', save);

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy) return;
  const answer = read();
  if (!answer) {
    showProblem(invalid);
    return;
  }
  lock(true);
  if (answer.where) answer.where = await locate(answer.where);
  lock(false);
  if (plan.update(answer)) location.assign(form.dataset.next!);
  else showProblem(unsaved);
});

fill();
for (const input of early) {
  if (input === zipInput) input.value = earlyZip!;
  else input.checked = true;
}
if (early.length > 0) save();
form.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled = false;

// A page the browser kept, or loaded ahead of time, may show an older answer.
addEventListener('pageshow', (e) => {
  if (!e.persisted) return;
  showProblem(null);
  fill();
});
document.addEventListener('prerenderingchange', fill);
