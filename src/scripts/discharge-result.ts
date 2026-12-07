// Fills in /discharge/result and /discharge/print from the list kept in this tab.
import { betterNearby, type Facts, rank, type Ranked, type Ranking, rehabCells, type Stay } from '../lib/discharge/rank';
import { formatDate, lateSources } from '../lib/facility/freshness';
import type { Source } from '../lib/models/pages';
import { discharge } from '../lib/store/session';

const root = document.querySelector<HTMLElement>('[data-discharge]')!;
const paper = root.dataset.discharge === 'print';
const find = <T extends HTMLElement = HTMLElement>(name: string) => root.querySelector<T>(`[data-${name}]`)!;
const all = (selector: string) => root.querySelectorAll<HTMLElement>(selector);

const TITLE: Record<Stay, string> = paper
  ? { rehab: 'Our choices for rehab, in order', long_term: 'Our choices for long-term care, in order' }
  : { rehab: 'Your list, ranked for a rehab stay', long_term: 'Your list, ranked for long-term care' };

function el(tag: string, ...children: (Node | string)[]): HTMLElement {
  const node = document.createElement(tag);
  node.append(...children);
  return node;
}

function link(href: string, text: string): HTMLElement {
  const a = el('a', text);
  a.setAttribute('href', href);
  return a;
}

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** null: the place is gone from our records. */
async function getFacts(slug: string): Promise<Facts | null> {
  const response = await fetch(`/api/discharge/facts?slug=${encodeURIComponent(slug)}`, { signal: AbortSignal.timeout(15_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`facts: ${response.status}`);
  return (await response.json()) as Facts;
}

function card({ facts, plus, medicare_warning, reasons }: Ranked, index: number): HTMLElement {
  const { card: entry } = facts;
  const { stars } = entry;
  const values: Record<string, string> = {
    NAME: entry.name,
    SLUG: entry.slug,
    TYPE: `${entry.type_line} · ${facts.city}`,
    HEADLINE: entry.headline,
    KIND: entry.headline_kind === 'plain' ? 'info' : entry.headline_kind,
    NUMBER: String(index + 1),
    PLUS: plus,
    WARNING: medicare_warning ?? '',
    QUALITY: String(entry.quality),
    STARS: String(stars),
  };
  const li = document.createElement('li');
  const template = find(`card="${entry.quality === null ? 'stars' : 'score'}"`);
  li.innerHTML = template.innerHTML.replace(/__([A-Z]+)__/g, (_, key: string) => escape(values[key] ?? ''));
  if (!medicare_warning) li.querySelector('.check-first')!.remove();
  if (stars === null) li.querySelectorAll('.stars-box__row, .stars-box__n').forEach((part) => part.remove());
  else li.querySelectorAll('.stars-box__s').forEach((star, i) => star.classList.toggle('is-on', i < stars));
  li.querySelector('[data-reasons]')!.append(...reasons.map(({ text }) => el('li', text)));
  return li;
}

function paperItem({ facts: { card: entry, city, phone }, plus, concern }: Ranked): HTMLElement {
  const stars = entry.kind === 'snf' ? [entry.stars === null ? 'no Medicare stars' : `${entry.stars} of 5 Medicare stars`] : [];
  const about = [city, ...stars, ...(phone ? [phone] : [])].join(', ');
  return el('li', el('strong', entry.name), ` (${about}). Biggest plus: ${plus}${concern ? ` Concern: ${concern}` : ''}`);
}

function bottomLine({ homes, assisted }: Ranking, stay: Stay): (Node | string)[] {
  const noMedicare = ({ facts }: Ranked) => stay === 'rehab' && facts.card.flags.medicare === false;
  const [first, second] = homes.length > 0 ? homes : assisted;
  if (!first) {
    return stay === 'rehab'
      ? ['None of these places can be ranked for rehab. Ask the case manager for Medicare-certified nursing homes.']
      : ['None of these places can be ranked. Ask the case manager for other places.'];
  }
  // They go last, so no other home takes it either.
  if (noMedicare(first)) {
    return ['None of these nursing homes is listed as taking Medicare, so Medicare may not pay for rehab there. Ask the case manager for Medicare-certified nursing homes.'];
  }
  const { name, headline, headline_kind } = first.facts.card;
  const line: (Node | string)[] = ['Ask the case manager to ', el('strong', `check ${name} first`), '.'];
  if (headline_kind === 'serious') line.push(` It still has a serious problem on record (${headline}), so ask about it before you agree.`);
  if (first.medicare_warning) line.push(` ${first.medicare_warning}`);
  if (second && !noMedicare(second)) {
    line.push(` If it has no bed, ask about ${second.facts.card.name} next.`);
    if (second.medicare_warning) line.push(` ${second.medicare_warning}`);
  }
  return line;
}

function callItem({ facts: { card: entry, phone, question } }: Ranked): HTMLElement {
  const item = el('li', el('strong', entry.name));
  if (phone) {
    const call = link(`tel:+1${phone.replace(/\D/g, '').replace(/^1/, '').slice(0, 10)}`, phone);
    call.className = 'tap';
    item.append(' ', call);
  }
  if (question) item.append(el('p', `“${question}”`));
  return item;
}

function cell(tag: 'th' | 'td', role: string, text: string, label?: string): HTMLElement {
  const node = el(tag, el('span', text));
  node.setAttribute('role', role);
  if (tag === 'th') node.setAttribute('scope', role === 'rowheader' ? 'row' : 'col');
  if (label) node.dataset.label = label;
  return node;
}

function showRehab(homes: Ranked[]) {
  const rows = homes.map(({ facts }) => ({ name: facts.card.name, cells: rehabCells(facts) }));
  find('rehab').hidden = rows.length === 0;
  if (rows.length === 0) return;
  find('rehab-head').replaceChildren(...['Place', ...rows[0]!.cells.map(({ short }) => short)].map((text) => cell('th', 'columnheader', text)));
  find('rehab-rows').replaceChildren(
    ...rows.map(({ name, cells }) => {
      const row = el('tr', cell('th', 'rowheader', name, 'Place'), ...cells.map(({ short, text }) => cell('td', 'cell', text, short)));
      row.setAttribute('role', 'row');
      return row;
    }),
  );
}

function showScreen(ranking: Ranking, stay: Stay) {
  const { homes, assisted, left_out } = ranking;
  find('lead').textContent = stay === 'rehab' ? 'For a short rehab stay, hoping to go home after.' : 'For living there for months or longer.';
  find('who').textContent = stay === 'rehab' ? 'a short-term rehab patient' : 'a new long-term resident';
  find('bottom').replaceChildren(...bottomLine(ranking, stay));
  find('left').hidden = left_out.length === 0;
  find('left-list').replaceChildren(...left_out.map(({ name, why }) => el('li', el('strong', `${name}:`), ` ${why}`)));
  find('calls').replaceChildren(...[...homes, ...assisted].map(callItem));
  showRehab(stay === 'rehab' ? homes : []);
  const nearby = betterNearby(ranking);
  find('nearby').hidden = nearby.length === 0;
  find('nearby-list').replaceChildren(
    ...nearby.map(({ slug, name, type_line, stars, distance_mi, from }) =>
      el('li', link(`/facility/${slug}`, name), `: ${stars} of 5 Medicare stars. ${type_line}, about ${distance_mi} miles from ${from}.`),
    ),
  );
}

/** "Medicare (CMS), 1 November 2026". Each source once, with its oldest date. */
function dated(sources: Source[]): string {
  const dates = new Map<string, string>();
  for (const { name, as_of } of sources) if (as_of < (dates.get(name) ?? '9')) dates.set(name, as_of);
  return [...dates].map(([name, date]) => `${name}, ${formatDate(date)}`).join('; ');
}

let starts = 0;

async function start() {
  const run = ++starts;
  const { names = [], stay = 'rehab' } = discharge.get();
  const unchecked = names.some(({ slug }) => !slug);
  for (const part of all('[data-ready], [data-failed], [data-none]')) part.hidden = true;
  find('empty').hidden = names.length > 0;
  find('unchecked').hidden = !unchecked;
  find('status').textContent = '';
  if (names.length === 0 || unchecked) return;

  find('status').textContent = 'Loading the records…';
  const slugs = [...new Set(names.map(({ slug }) => slug!))];
  // All or nothing: half a list could put the wrong place first.
  const loaded = await Promise.all(slugs.map(getFacts)).catch(() => null);
  if (run !== starts) return;
  find('status').textContent = '';
  if (!loaded) {
    find('failed').hidden = false;
    return;
  }

  // An old and a new slug can be the same place.
  const places = new Map(loaded.filter((facts) => facts !== null).map((facts) => [facts.card.slug, facts]));
  const ranking = rank([...places.values()], stay);
  slugs.forEach((slug, i) => {
    if (!loaded[i]) ranking.left_out.push({ name: names.find((name) => name.slug === slug)!.raw_name, why: 'we no longer have a record for it.' });
  });
  const sources = [...ranking.homes, ...ranking.assisted].flatMap(({ facts }) => facts.sources);
  const late = lateSources(sources);
  const none = ranking.homes.length + ranking.assisted.length === 0;
  if (paper && none) {
    find('none').hidden = false;
    return;
  }

  root.querySelector('h1')!.textContent = TITLE[stay];
  for (const part of all('[data-stay]')) part.hidden = part.dataset.stay !== stay;
  for (const group of ['homes', 'assisted'] as const) {
    find(group).hidden = ranking[group].length === 0;
    find(`${group}-list`).replaceChildren(...ranking[group].map(paper ? paperItem : card));
  }
  find('sources').textContent = sources.length > 0 ? `Records: ${dated(sources)}.` : '';
  find('late').hidden = late.length === 0;
  find('late-list').textContent = dated(late);
  if (paper) find('date').textContent = new Date().toLocaleDateString('en-GB', { dateStyle: 'long' });
  else {
    showScreen(ranking, stay);
    find('print-link').hidden = none;
  }
  for (const part of all('[data-ready]')) part.hidden = false;
  document.dispatchEvent(new CustomEvent('fcc:compare')); // there are new compare buttons
}

root.querySelector('[data-print]')?.addEventListener('click', () => window.print());
find('again').addEventListener('click', () => {
  void start().then(() => root.querySelector<HTMLElement>('h1')!.focus()); // the button goes away
});

// A page loaded ahead of time, or kept by the browser, may have an older list.
if ((document as Document & { prerendering?: boolean }).prerendering) {
  document.addEventListener('prerenderingchange', () => void start(), { once: true });
} else {
  void start();
}
addEventListener('pageshow', (event) => {
  if (event.persisted) void start();
});
