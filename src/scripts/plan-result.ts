// Fills in /plan/result and /plan/print from the answers kept in this tab.
import './ui-c.ts'; // first, so its tabs are set up before we listen to them
import { formatDate } from '../lib/facility/freshness';
import type { SearchChunk, SearchIndexEntry } from '../lib/models/pages';
import { buildPlan, type Payer, type Plan, type PlanStep, type Source } from '../lib/plan/rules';
import type { HelpNeed, PlanAnswers } from '../lib/plan/types';
import { type FitReason, scoreFit } from '../lib/score/fit';
import { filterEntries, type Place, type Sort, sortEntries, typeLine } from '../lib/search/list';
import type { Resolved } from '../lib/search/resolve';
import { plan } from '../lib/store/session';

const PLACES = 3;
const TICKS_KEY = 'fcc:v1:plan-steps';

const WHO: Record<PlanAnswers['who'], { title: string; lead: string }> = {
  me: { title: 'Your care plan', lead: 'For you' },
  parent: { title: "Your parent's care plan", lead: 'For a parent' },
  spouse: { title: "Your spouse or partner's care plan", lead: 'For a spouse or partner' },
  other: { title: 'Your care plan for someone else', lead: 'For someone else' },
};

const HELP: Record<HelpNeed, string> = {
  bathing: 'bathing or dressing',
  medicines: 'medicines',
  memory: 'memory problems',
  walking: "can't walk without help",
  nursing: 'nursing care every day',
  rehab: 'rehab after a hospital stay',
  hospice: 'hospice',
};

const find = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];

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

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** "Source: hcai.ca.gov, 17 February 2026". Each page is named once, with its newest date. */
function sourceLine(sources: Source[]): HTMLElement {
  const dates = new Map<string, string>();
  for (const { source_url: url, as_of } of sources) {
    if (as_of > (dates.get(url) ?? '')) dates.set(url, as_of);
  }
  const links = [...dates].flatMap(([url, date], i) => [
    i ? '; ' : '',
    link(url, new URL(url).hostname.replace(/^www\./, '')),
    `, ${formatDate(date)}`,
  ]);
  const line = el('span', dates.size > 1 ? 'Sources: ' : 'Source: ', ...links);
  line.className = 'plan-source';
  return line;
}

const root = find('[data-plan]')!;
const paper = root.dataset.plan === 'print';

/* ---------- The plan ---------- */

function shortVersion({ care_level, cost, who_pays }: Plan): HTMLElement[] {
  const { id, title, why } = care_level;
  const medicare = who_pays.find((payer) => payer.id === 'medicare')!.text;
  const rehab = id === 'rehab';
  const pays = el(
    'li',
    el('strong', rehab ? 'Medicare can help with rehab.' : 'What Medicare pays:'),
    ` ${medicare[rehab ? 1 : 0]} `,
  );
  if (!paper) {
    pays.append(link(rehab ? '/guides/medicare-rehab-3-day-rule' : '/guides/does-medicare-pay-for-assisted-living', 'Why'));
  }
  const price = el('li', el('strong', 'Cost:'), ` ${cost.text} `);
  if (cost.nursing_home) price.append(sourceLine([cost.nursing_home]));
  return [el('li', el('strong', id === 'not_sure' ? `${title}.` : `Best fit: ${lowerFirst(title)}.`), ` ${why}`), pays, price];
}

function stepBody(step: PlanStep): HTMLElement[] {
  const body = step.body.map((text) => el('p', text));
  if (step.phone) {
    const call = link(step.phone.tel, step.phone.number);
    const line = el('p', call, el('span', `${step.phone.name}, free`));
    line.className = 'phone-line';
    body.push(line);
  }
  if (step.items.length > 0) {
    if (step.items_label) body.push(el('p', el('strong', `${step.items_label}:`)));
    body.push(el('ul', ...step.items.map((item) => el('li', item))));
  }
  if (!paper) {
    if (step.id === 'pay') body.push(el('p', link('#who-pays', 'See who pays for what')));
    if (step.id === 'shortlist') body.push(el('p', link('#places', 'See the places')));
    if (step.id === 'visit') body.push(el('p', link('/guides/how-to-tour', 'What to look for on a visit')));
  }
  return body;
}

function payerRow({ title, text, sources }: Payer): HTMLElement {
  const detail = el('dd', ...text.map((t) => el('p', t)));
  if (sources.length > 0) detail.append(el('p', sourceLine(sources)));
  return el('div', el('dt', title), detail);
}

/* ---------- Ticked steps: kept in this tab, like the answers ---------- */

function readTicks(): string[] {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(TICKS_KEY) ?? '[]');
    return Array.isArray(saved) ? saved.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function showTicks() {
  const boxes = all('[data-step-done]') as HTMLInputElement[];
  for (const box of boxes) {
    const li = box.closest('li')!;
    li.classList.toggle('is-done', box.checked);
    li.querySelector('.step-done__state')!.textContent = box.checked ? 'Done' : 'Not done yet';
  }
  find('[data-steps-count]')!.textContent = `${boxes.filter((box) => box.checked).length} of ${boxes.length} steps done`;
}

function screenStep(step: PlanStep, index: number): Node {
  const li = find<HTMLTemplateElement>('[data-step-template]')!.content.cloneNode(true) as DocumentFragment;
  li.querySelector('details')!.open = index === 0;
  li.querySelector('summary')!.textContent = step.title;
  li.querySelector('[data-step-body]')!.replaceChildren(...stepBody(step));
  const box = li.querySelector<HTMLInputElement>('[data-step-done]')!;
  box.value = step.id;
  box.checked = readTicks().includes(step.id);
  return li;
}

function paperStep(step: PlanStep, index: number): Node {
  const box = el('span');
  box.className = 'tickbox';
  box.setAttribute('aria-hidden', 'true');
  return el('li', el('h3', box, `${index + 1}. ${step.title}`), ...stepBody(step));
}

function showPlan(answers: Partial<PlanAnswers>): Plan {
  const result = buildPlan(answers);
  const { who = 'other', where, help = [] } = answers;
  const area = where && (where.county && !result.outside_ca ? `${where.county} County` : `ZIP code ${where.zip}`);
  const { title, lead } = answers.who ? WHO[who] : { title: 'Your care plan', lead: 'For care' };

  find('[data-plan-title]')!.textContent = title;
  find('[data-plan-lead]')!.textContent =
    `${lead}${area ? ` in ${area}` : ''}.${help.length > 0 ? ` Help needed: ${help.map((h) => HELP[h]).join(', ')}.` : ''}`;
  find('[data-plan-steps]')!.replaceChildren(...result.steps.map(paper ? paperStep : screenStep));
  find('[data-plan-pays]')!.replaceChildren(...result.who_pays.map(payerRow));
  find('[data-plan-short]')!.replaceChildren(...shortVersion(result));
  if (paper) {
    find('[data-plan-date]')!.textContent = new Date().toLocaleDateString('en-GB', { dateStyle: 'long' });
    // HICAP and the CRISISline are California's.
    if (result.outside_ca) find('[data-plan-help]')!.textContent = 'Eldercare Locator (any state): 1-800-677-1116.';
    return result;
  }
  const others = result.who_pays.filter(({ id }) => id !== 'medicare' && id !== 'own_money');
  find('[data-plan-short-more]')!.replaceChildren(
    ...others.map((payer) => el('li', el('strong', `${payer.title}:`), ` ${payer.text[0]}`)),
  );
  find('[data-plan-urgent]')!.hidden = answers.when !== 'days';
  find('[data-plan-no-va]')!.hidden = answers.veteran !== 'no' || result.who_pays.some(({ id }) => id === 'va');
  showTicks();
  return result;
}

/* ---------- The places ---------- */

/** What to check first, or else why it fits. */
function whyLine(reasons: FitReason[]): { label: string; text: string } {
  const care = reasons.filter((r) => r.part === 'care');
  const open = care.filter((r) => r.met !== true);
  const shown = open.length > 0 ? open : care;
  return { label: open.length > 0 ? 'Check first:' : 'Why it fits:', text: shown.map((r) => r.text).join(' ') };
}

interface Match {
  entry: SearchIndexEntry;
  match: number;
  fit: number;
  quality: string;
  reasons: FitReason[];
  line: string;
}

function toMatch(entry: SearchIndexEntry, place: Place, answers: Partial<PlanAnswers>): Match {
  const { match, fit, quality, reasons } = scoreFit(answers, entry);
  const stars = entry.kind === 'snf' && entry.stars !== null ? ` · ${entry.stars} of 5 Medicare stars` : '';
  return {
    entry,
    match,
    fit,
    quality: quality === null ? 'No score yet' : String(quality),
    // fit.ts still tells some families to pay from savings first. We don't give that advice.
    reasons: reasons.filter((r) => !r.text.includes('paying from savings at first')),
    line: `${typeLine(place, entry)}${paper ? stars : ''}`,
  };
}

function placeCard({ entry, match, fit, quality, reasons, line }: Match, index: number): HTMLElement {
  const why = whyLine(reasons);
  const values: Record<string, string> = {
    NAME: entry.name,
    SLUG: entry.slug,
    TYPE: line,
    HEADLINE: entry.headline,
    KIND: entry.headline_kind === 'plain' ? 'info' : entry.headline_kind,
    NUMBER: String(index + 1),
    WHYLABEL: why.label,
    WHY: why.text,
    MATCH: String(match),
    FIT: String(fit),
    QUALITY: quality,
    STARS: String(entry.stars),
  };
  const li = document.createElement('li');
  const template = find(`[data-place-template="${entry.quality === null ? 'stars' : 'score'}"]`)!;
  li.innerHTML = template.innerHTML.replace(/__([A-Z]+)__/g, (_, key: string) => escape(values[key] ?? ''));
  const { stars } = entry;
  if (stars === null) li.querySelectorAll('.stars-box__row, .stars-box__n').forEach((part) => part.remove());
  else li.querySelectorAll('.stars-box__s').forEach((star, i) => star.classList.toggle('is-on', i < stars));
  li.querySelector('[data-place-reasons]')!.append(...reasons.map((r) => el('li', r.text)));
  return li;
}

const paperPlace = ({ entry, match, fit, quality, reasons, line }: Match): HTMLElement =>
  el(
    'li',
    el('strong', entry.name),
    `, ${entry.city}. ${line}. ${entry.headline}. Match ${match}, Fit ${fit}, Quality: ${lowerFirst(quality)} (draft). ${reasons.map((r) => r.text).join(' ')}`,
  );

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return (await response.json()) as T;
}

/** Says why there are no places. */
function showNote(text: string, again = false) {
  if (paper) {
    find('[data-places-intro]')!.textContent = text;
    return;
  }
  find('[data-places-intro]')!.textContent = '';
  find('[data-places-note-text]')!.textContent = text;
  find('[data-places-note]')!.hidden = false;
  find('[data-places-again]')!.hidden = !again;
  find('[data-places-status]')!.textContent = text;
}

function showMatches(found: SearchIndexEntry[], place: Place, miles: number, sources: SearchChunk['sources'], answers: Partial<PlanAnswers>) {
  // The best matches. Fit and Quality put the same places in another order.
  const best = sortEntries(found, 'match', answers).slice(0, PLACES);
  const inOrder = (sort: Sort) => sortEntries(best, sort, answers).map((entry) => toMatch(entry, place, answers));
  const list = find('[data-places-list]')!;

  find('[data-places-intro]')!.textContent =
    best.length === 1
      ? `The only place we found within ${miles} miles of ${place.name}.`
      : `The ${best.length} best matches within ${miles} miles of ${place.name}. Check each one before you decide.`;
  // Archived releases only matter on a facility's own page.
  const records = sources.filter((s) => s.expected_days !== null);
  find('[data-places-sources]')!.textContent = `Records: ${records.map((s) => `${s.name}, ${formatDate(s.as_of)}`).join('; ')}.`;
  if (paper) {
    list.replaceChildren(...inOrder('match').map(paperPlace));
    return;
  }

  const show = (sort: Sort) => {
    list.replaceChildren(...inOrder(sort).map(placeCard));
    find('[data-places-status]')!.textContent = `${best.length} ${best.length === 1 ? 'place' : 'places'}, sorted by ${sort}.`;
    document.dispatchEvent(new CustomEvent('fcc:compare')); // there are new compare buttons
  };
  const compare = find<HTMLAnchorElement>('[data-places-compare]')!;
  compare.href = `/compare?f=${best.map((e) => e.slug).join(',')}`;
  compare.hidden = best.length < 2;
  compare.querySelector('span')!.textContent = `Compare these ${best.length}`;
  const more = find<HTMLAnchorElement>('[data-places-all]')!;
  more.href = `/search?q=${place.name}&miles=${miles}`;
  more.textContent = `See all places near ${place.name}`;
  find('#seg-psort')!.addEventListener('fcc:seg', (e) => show((e as CustomEvent<{ key: Sort }>).detail.key));
  all('[data-places-found]').forEach((part) => (part.hidden = false));
  show('match');
}

async function loadPlaces(answers: Partial<PlanAnswers>, { care_level, outside_ca }: Plan) {
  const { where } = answers;
  if (!where) {
    showNote('Tell us where care would be, and we can suggest places.');
    return;
  }
  const nursing = care_level.id === 'rehab' || care_level.id === 'nursing_home';
  if (outside_ca && !nursing && care_level.id !== 'not_sure') {
    showNote('We cover assisted living in California only, for now. The Eldercare Locator can help in any state: 1-800-677-1116.');
    return;
  }
  if (!paper) find('[data-places-note]')!.hidden = true;
  find('[data-places-intro]')!.textContent = 'Finding places…';
  try {
    const here = await getJson<Resolved>(`/api/search/resolve?q=${where.zip}`);
    if (here.kind !== 'zip' && here.kind !== 'city') {
      showNote(`We don't have places for ZIP code ${where.zip} yet. Try one nearby.`);
      return;
    }
    const { lat, lng, county } = here;
    if (where.lat === null) {
      // The lookup failed when they answered. Now we know the county, so its costs can show too.
      answers = { ...answers, where: { ...where, lat, lng, county } };
      plan.update(answers);
      showPlan(answers);
    }
    const chunk = await getJson<SearchChunk>(`/data/index/${here.chunk_key}.json`);
    // A place across the county line can be nearer than one in the county.
    const near = await Promise.allSettled(chunk.neighbors.map((key) => getJson<SearchChunk>(`/data/index/${key}.json`)));
    const loaded = near.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
    const entries = new Map([chunk, ...loaded].flatMap((c) => c.items).map((e) => [e.slug, e]));
    const place = { name: where.zip, lat, lng };
    const type = nursing ? 'snf' : care_level.id === 'not_sure' ? 'all' : 'rcfe';
    const found = filterEntries([...entries.values()], place, { type, needs: [], miles: where.max_miles });
    const partial = loaded.length < near.length;
    if (found.length > 0) {
      showMatches(found, place, where.max_miles, chunk.sources, answers);
      if (partial) find('[data-places-intro]')!.append(" We couldn't load every area nearby, so some places may be missing.");
    } else if (partial) {
      throw new Error('An area nearby did not load');
    } else {
      const kind = { snf: 'nursing homes', rcfe: 'assisted living', all: 'places' }[type];
      showNote(`We found no ${kind} within ${where.max_miles} miles of ${where.zip}. Try a wider area.`);
    }
  } catch (error) {
    console.error(error);
    showNote("We couldn't load the places. The rest of your plan is here.", true);
  }
}

/* ---------- Start ---------- */

function start() {
  const answers = plan.get();
  if (Object.keys(answers).length === 0) {
    location.replace('/plan');
    return;
  }
  const result = showPlan(answers);
  root.hidden = false;
  const places = loadPlaces(answers, result);

  const print = find<HTMLButtonElement>('[data-print]');
  print?.addEventListener('click', () => window.print());
  // Not before the places are on the paper.
  void places.finally(() => print?.removeAttribute('disabled'));
  find('[data-places-again]')?.addEventListener('click', () => {
    find('#places-h')!.tabIndex = -1;
    find('#places-h')!.focus(); // the button goes away
    const now = plan.get();
    void loadPlaces(now, buildPlan(now));
  });
  root.addEventListener('change', (e) => {
    if (!(e.target instanceof Element) || !e.target.matches('[data-step-done]')) return;
    showTicks();
    const done = (all('[data-step-done]') as HTMLInputElement[]).filter((box) => box.checked).map((box) => box.value);
    try {
      sessionStorage.setItem(TICKS_KEY, JSON.stringify(done));
    } catch {
      // Storage is full or blocked: the tick shows, but isn't kept.
    }
  });
  root.addEventListener('click', (e) => {
    if (e.target instanceof Element && e.target.closest('a[href="#who-pays"]')) find<HTMLDetailsElement>('#who-pays')!.open = true;
  });
  // Back from changing an answer, to a page the browser kept as it was.
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && JSON.stringify(plan.get()) !== JSON.stringify(answers)) location.reload();
  });
}

// A page loaded ahead of time may not have the last answer yet.
if ((document as Document & { prerendering?: boolean }).prerendering) {
  document.addEventListener('prerenderingchange', start, { once: true });
} else {
  start();
}
