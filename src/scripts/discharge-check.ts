// /discharge/check: looks up each name on the hospital's list. The family confirms, fixes or skips every one.
// The saved list keeps only names that aren't skipped, and a slug only once the family has confirmed it.
import type { Candidate, NameMatches } from '../lib/discharge/match';
import type { SearchIndexEntry } from '../lib/models/pages';
import { zipState } from '../lib/search/geo';
import { discharge, type DischargeName } from '../lib/store/session';

type View = 'ask' | 'search' | 'done' | 'skipped';
interface Row {
  el: HTMLLIElement;
  entry: DischargeName;
  view: View;
  sure: boolean;
  candidates: Candidate[];
  place: Candidate | null;
}

const LOOKUP_MS = 15_000;
/** The most /api/facilities returns. */
const MAX_SLUGS = 20;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const template = $<HTMLTemplateElement>('check-row');
const form = $<HTMLFormElement>('check-form');
const problem = $('check-problem');
const all = $('check-all');
const batch = Number($('check').dataset.batch);

let rows: Row[] = [];
let starts = 0;

const isPending = ({ view }: Row) => view === 'ask' || view === 'search';
const where = ({ city, state }: Candidate) => (state === 'ca' || !state ? city : `${city}, ${state.toUpperCase()}`);
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function chunks<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}

async function getJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(LOOKUP_MS) });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return (await response.json()) as T;
}

async function lookUp(names: string[]): Promise<NameMatches[]> {
  const headers = { 'Content-Type': 'application/json' };
  const answers = await Promise.all(
    chunks(names, batch).map((part) =>
      getJson<{ matches: NameMatches[] }>('/api/discharge/match', { method: 'POST', headers, body: JSON.stringify({ names: part }) }),
    ),
  );
  return answers.flatMap(({ matches }) => matches);
}

/** The places the family confirmed before, when they come back to this page. */
async function getConfirmed(slugs: string[]): Promise<Map<string, Candidate>> {
  const answers = await Promise.all(
    chunks([...new Set(slugs)], MAX_SLUGS).map((part) =>
      getJson<{ items: SearchIndexEntry[] }>(`/api/facilities?slugs=${part.map(encodeURIComponent).join(',')}`),
    ),
  );
  return new Map(
    answers.flatMap(({ items }) =>
      items.map(({ slug, name, city, scope, zip }) => [slug, { slug, name, city, state: scope === 'ca_full' ? 'ca' : (zipState(zip) ?? '') }] as const),
    ),
  );
}

function save(): boolean {
  const { stay } = Object.fromEntries(new FormData(form)) as { stay: 'rehab' | 'long_term' };
  const names = rows.filter(({ view }) => view !== 'skipped').map(({ entry, place }) => ({ ...entry, slug: place?.slug ?? null }));
  return discharge.update({ names, stay });
}

/** The button for a place. Text only goes in through textContent: it comes from a photo. */
function pickButton(row: Row, place: Candidate, only: boolean): HTMLLIElement {
  const item = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = only ? 'btn btn--primary' : 'btn btn--secondary';
  button.textContent = only ? 'Yes, that’s it' : `${place.name}, ${where(place)}`;
  button.addEventListener('click', () => {
    row.place = place;
    show(row, 'done');
  });
  item.append(button);
  return item;
}

function draw(row: Row) {
  const { el, entry, view, sure, candidates, place } = row;
  const part = <T extends HTMLElement>(name: string) => el.querySelector<T>(`[data-${name}]`)!;
  for (const section of el.querySelectorAll<HTMLElement>('[data-view]')) section.hidden = section.dataset.view !== view;
  el.classList.toggle('is-unsure', isPending(row) && !sure);
  part('read').textContent = `Your list says: “${entry.raw_name}”`;
  if (view === 'ask') {
    const [first] = candidates as [Candidate];
    // For an exact match, name the one place that "Yes" confirms. Searching shows the others.
    const only = sure || candidates.length === 1;
    part('question').textContent = only ? `Is this ${first.name}, ${where(first)}?` : 'Which of these is it?';
    part('picks').replaceChildren(...(only ? [first] : candidates).map((candidate) => pickButton(row, candidate, only)));
  }
  if (view === 'done' && place) {
    part('name').textContent = place.name;
    part('city').textContent = `, ${where(place)}`;
    part('change').textContent = ` ${place.name}`;
  }
}

/** The parts that depend on every row. */
function drawTotals() {
  const places = new Set(rows.filter(({ view }) => view === 'done').map(({ place }) => place!.slug)).size;
  $('check-rank').textContent = places > 0 ? `Rank ${places === 1 ? 'this 1 place' : `these ${places} places`}` : 'Rank these places';
  const sure = rows.filter((row) => row.view === 'ask' && row.sure);
  all.hidden = sure.length < 2;
  all.querySelector('button')!.textContent = `Yes, the ${sure.length} exact matches are right`;
  problem.hidden = true;
}

/** After something the user did. Focus follows, so a keyboard or screen reader keeps its place. */
function show(row: Row, view: View) {
  row.view = view;
  if (view !== 'done') row.place = null;
  draw(row);
  drawTotals();
  save();
  if (view === 'ask') row.el.focus();
  else row.el.querySelector<HTMLElement>(view === 'search' ? 'input' : `[data-view="${view}"]`)!.focus();
}

async function searchAgain(row: Row) {
  const input = row.el.querySelector('input')!;
  const message = row.el.querySelector('[data-message]')!;
  const button = row.el.querySelector<HTMLButtonElement>('[type="submit"]')!;
  const text = input.value.trim();
  if (!text || button.ariaDisabled === 'true') return;
  button.ariaDisabled = 'true';
  message.textContent = 'Searching…';
  const [found] = await lookUp([text]).catch(() => [null]);
  button.ariaDisabled = null;
  message.textContent = '';
  if (row.view !== 'search') return; // skipped meanwhile
  if (found?.candidates.length) {
    row.candidates = found.candidates;
    row.sure = false;
    show(row, 'ask');
  } else {
    message.textContent = found
      ? `We couldn’t find “${text}”. Check the spelling, or add the city.`
      : 'The search didn’t work. Check your internet connection, then try again.';
  }
}

function addRow(entry: DischargeName, { sure, candidates }: NameMatches, place: Candidate | null): Row {
  const el = (template.content.cloneNode(true) as DocumentFragment).querySelector('li')!;
  const row: Row = { el, entry, sure, candidates, place, view: place ? 'done' : candidates.length > 0 ? 'ask' : 'search' };
  const search = el.querySelector('form')!;
  search.querySelector('input')!.value = entry.raw_name;
  if (row.view === 'search') el.querySelector('[data-message]')!.textContent = 'We couldn’t find this place. Fix the name, or skip it.';
  search.addEventListener('submit', (event) => {
    event.preventDefault();
    void searchAgain(row);
  });
  el.addEventListener('click', ({ target }) => {
    const action = (target as Element).closest<HTMLElement>('[data-do]')?.dataset.do;
    if (action === 'search') show(row, 'search');
    if (action === 'skip') show(row, 'skipped');
    if (action === 'change') show(row, row.candidates.length > 0 ? 'ask' : 'search');
  });
  draw(row);
  return row;
}

async function start() {
  const run = ++starts;
  const { names = [], stay = 'rehab' } = discharge.get();
  for (const id of ['check-lead', 'check-unreadable', 'check-failed', 'check-list']) $(id).hidden = true;
  $('check-empty').hidden = names.length > 0;
  $('check-h').textContent = 'Check the names';
  $('check-status').textContent = names.length > 0 ? 'Looking up the names…' : '';
  if (names.length === 0) return;

  try {
    const [matches, confirmed] = await Promise.all([
      lookUp(names.map(({ raw_name, address, city }) => [raw_name, address, city].filter(Boolean).join(', '))),
      getConfirmed(names.flatMap(({ slug }) => slug ?? [])),
    ]);
    if (run !== starts) return;
    rows = names.map((entry, i) => addRow(entry, matches[i]!, confirmed.get(entry.slug ?? '') ?? null));
  } catch {
    if (run !== starts) return;
    $('check-status').textContent = '';
    $('check-failed').hidden = false;
    return;
  }
  $('check-status').textContent = '';
  const unreadable = rows.every(({ view }) => view === 'search');
  if (!unreadable) $('check-h').textContent = `We found ${count(names.length, 'name')}. Please check ${names.length === 1 ? 'it' : 'them'}.`;
  $('check-lead').hidden = unreadable;
  $('check-unreadable').hidden = !unreadable;
  $('check-rows').replaceChildren(...rows.map(({ el }) => el));
  form.querySelector<HTMLInputElement>(`[name="stay"][value="${stay}"]`)!.checked = true;
  drawTotals();
  $('check-list').hidden = false;
}

all.addEventListener('click', ({ target }) => {
  if (!(target as Element).closest('button')) return;
  const sure = rows.filter((row) => row.view === 'ask' && row.sure);
  for (const row of sure) {
    row.place = row.candidates[0]!;
    row.view = 'done';
    draw(row);
  }
  drawTotals();
  save();
  sure[0]?.el.querySelector<HTMLElement>('[data-view="done"]')!.focus();
});

$('check-next').addEventListener('click', () => rows.find(isPending)?.el.focus());
$('check-retry').addEventListener('click', () => {
  $('check-h').focus();
  void start();
});
form.addEventListener('change', save);

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const pending = rows.filter(isPending).length;
  const ready = pending === 0 && rows.some(({ view }) => view === 'done');
  if (ready && save()) {
    location.assign('/discharge/result');
    return;
  }
  $('check-problem-text').textContent =
    pending > 0
      ? `Confirm, fix or skip ${count(pending, 'more name')} first.`
      : ready
        ? 'Your browser didn’t save the list. Allow site data for this site, then try again.'
        : 'You skipped every name. Add at least one place to rank.';
  $('check-next').hidden = pending === 0;
  problem.hidden = false;
  problem.focus();
});

void start();

// A page the browser kept, or loaded ahead of time, may show an older list.
addEventListener('pageshow', (event) => {
  if (event.persisted) void start();
});
document.addEventListener('prerenderingchange', () => void start());
