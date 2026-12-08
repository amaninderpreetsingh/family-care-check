// The search list: filters, sort, "Show more" and the no-results message, all in the browser.
// Filters and sort are kept in the URL: ?sort=fit&type=snf&f=memory,medi_cal&miles=15
import './ui-c.ts'; // first, so its tabs are set up and its Clear handler runs before ours
import { formatDate } from '../lib/facility/freshness';
import type { SearchChunk, SearchIndexEntry } from '../lib/models/pages';
import { scoreFit } from '../lib/score/fit';
import {
  type Filters,
  filterEntries,
  MILES,
  type Need,
  PAGE_SIZE,
  type Place,
  type Sort,
  sortEntries,
  START,
  typeLine,
} from '../lib/search/list';
import { plan } from '../lib/store/session';

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

const ms = (token: string) => {
  const value = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
  return (parseFloat(value) || 0) * (value.endsWith('ms') ? 1 : 1000);
};
const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const places = (n: number) => `${n} ${n === 1 ? 'place' : 'places'}`;

function start() {
  const { place, items, chunk } = JSON.parse($('[data-search-data]').textContent) as {
    place: Place;
    items: SearchIndexEntry[];
    chunk?: string;
  };
  const list = $('#results');
  const status = $('[data-search-status]');
  const moreFilters = $('#more-filters');
  const form = $<HTMLFormElement>('[data-filter-form]');
  const dialog = form.closest('dialog')!;
  const sortSeg = $('#seg-sort');
  const showMore = $('[data-show-more]');
  const widen = $('[data-widen]');
  const remove = $('[data-remove-filter]');
  const loadError = $('[data-load-error]');
  /** Only for a town with no homes of its own: "These are the closest we have." */
  const closestNote = document.querySelector<HTMLElement>('[data-closest-note]');
  const chips = [...document.querySelectorAll<HTMLElement>('[data-chip-type]')];
  const boxes = [...form.querySelectorAll<HTMLInputElement>('input[name="f"]')];
  const radios = [...form.querySelectorAll<HTMLInputElement>('input[name="miles"]')];

  const entries = new Map(items.map((e) => [e.slug, e]));
  const cards = new Map([...list.querySelectorAll<HTMLElement>('[data-slug]')].map((li) => [li.dataset.slug, li]));
  const answers = plan.get();
  const hasPlan = Boolean(answers.help?.length);

  let filters = START;
  let startMiles = START.miles;
  let sort: Sort = 'quality';
  let limit = PAGE_SIZE;
  let loading = false;

  /* ---------- Cards ---------- */

  function makeCard(e: SearchIndexEntry): HTMLElement {
    const values: Record<string, string> = {
      NAME: e.name,
      SLUG: e.slug,
      TYPE: typeLine(place, e),
      HEADLINE: e.headline,
      KIND: e.headline_kind === 'plain' ? 'info' : e.headline_kind,
      QUALITY: String(e.quality),
      STARS: String(e.stars),
    };
    const li = document.createElement('li');
    li.dataset.slug = e.slug;
    li.innerHTML = $(`[data-card-template="${e.quality === null ? 'stars' : 'score'}"]`).innerHTML.replace(
      /__([A-Z]+)__/g,
      (_, key: string) => escape(values[key] ?? ''),
    );
    const { stars } = e;
    if (stars === null) li.querySelectorAll('.stars-box__row, .stars-box__n').forEach((el) => el.remove());
    else li.querySelectorAll('.stars-box__s').forEach((s, i) => s.classList.toggle('is-on', i < stars));
    return li;
  }

  function cardFor(e: SearchIndexEntry, number: number): HTMLElement {
    const li = cards.get(e.slug) ?? makeCard(e);
    cards.set(e.slug, li);
    li.dataset.card = String(number);
    li.querySelector('.rcard__num')!.textContent = String(number);
    li.querySelector('.rcard__title .sr-only')!.textContent = `${number}. `;
    if (hasPlan && !li.querySelector('.rcard__why')) {
      const { match, fit } = scoreFit(answers, e);
      const why = document.createElement('p');
      why.className = 'rcard__why';
      why.textContent = `Match ${match} and fit ${fit} out of 100 (draft), from your care plan.`;
      li.querySelector('.rcard__meta')!.after(why);
    }
    return li;
  }

  /** Puts these cards in the list. Ones already there glide to their new place. */
  function arrange(next: HTMLElement[], animate: boolean) {
    const duration = animate ? ms('--motion-duration-menu') : 0;
    const stay = duration > 0 ? next.filter((li) => li.isConnected) : [];
    const tops = stay.map((li) => li.getBoundingClientRect().top);
    const focused = document.activeElement;
    list.replaceChildren(...next);
    if (focused instanceof HTMLElement && list.contains(focused)) focused.focus({ preventScroll: true });

    const moved = stay
      .map((li, i) => ({ li, by: tops[i]! - li.getBoundingClientRect().top }))
      .filter(({ by }) => Math.abs(by) > 1);
    const easing = 'cubic-bezier(0.2, 0, 0, 1)';
    for (const { li, by } of moved) {
      // More than 10 moving at once is too much to follow, so they fade in instead.
      if (moved.length > 10) li.animate([{ opacity: 0 }, { opacity: 1 }], { duration: ms('--motion-duration-quick'), easing });
      else li.animate([{ transform: `translateY(${by}px)` }, { transform: 'none' }], { duration, easing });
    }
  }

  /* ---------- No results: name the filter that hides them ---------- */

  let removal: Partial<Filters> = {};

  function explainEmpty(): string {
    const { type, needs, miles } = filters;
    const labelOf = (need: Need) => boxes.find((b) => b.value === need)?.dataset.label ?? need;
    const kind = { all: 'places', rcfe: 'assisted living', snf: 'nursing homes' }[type];
    const wanted = needs.map((need) => `‘${labelOf(need)}’`).join(' and ');
    const title = `No ${kind}${wanted && ` matching ${wanted}`} within ${miles} miles of ${place.name}`;

    const on: { label: string; without: Partial<Filters> }[] = needs.map((need) => ({
      label: labelOf(need),
      without: { needs: needs.filter((n) => n !== need) },
    }));
    if (type !== 'all') on.push({ label: type === 'rcfe' ? 'Assisted living' : 'Nursing homes', without: { type: 'all' } });
    // The one whose removal brings back the most places.
    const [cause] = on
      .map((f) => ({ ...f, found: filterEntries([...entries.values()], place, { ...filters, ...f.without }).length }))
      .filter((f) => f.found > 0)
      .sort((a, b) => b.found - a.found);
    const wider = MILES.find((m) => m > miles);

    $('[data-empty-title]').textContent = title;
    $('[data-empty-text]').textContent =
      (cause ? `The ‘${cause.label}’ filter leaves out ${places(cause.found)}. ` : '') +
      (wider ? 'Try a wider area, or talk it through with a free counselor.' : 'Talk it through with a free counselor.');
    widen.hidden = !wider;
    widen.textContent = `Widen to ${wider} miles`;
    remove.hidden = on.length === 0;
    remove.textContent = cause ? `Remove ‘${cause.label}’` : 'Clear all filters';
    removal = cause ? cause.without : { type: 'all', needs: [] };
    return title;
  }

  /* ---------- Show the current filters and order ---------- */

  let announcing = 0; // the last timer. 0: nothing said yet
  function announce(message: string) {
    clearTimeout(announcing);
    // Wait for the dialog to close: until then, screen readers ignore the page behind it.
    announcing = window.setTimeout(() => {
      status.textContent = message;
    }, ms('--motion-duration-dialog-out') + 100);
  }

  function show({ animate = false, say = true } = {}) {
    const found = sortEntries(filterEntries([...entries.values()], place, filters), sort, answers);
    const visible = found.slice(0, limit);
    arrange(
      visible.map((e, i) => cardFor(e, i + 1)),
      animate,
    );

    $('[data-result-count]').textContent = places(found.length);
    $('[data-result-miles]').textContent = String(filters.miles);
    showMore.hidden = found.length <= limit;
    chips.forEach((c) => c.setAttribute('aria-pressed', String(c.dataset.chipType === filters.type)));
    const on = filters.needs.length + Number(filters.miles !== startMiles);
    $('[data-filter-count]').textContent = on ? ` (${on} on)` : '';

    // While more places are loading, we can't say there are none.
    const empty = found.length === 0 && !loading;
    const none = empty ? explainEmpty() : '';
    $('[data-empty]').hidden = !empty;
    if (closestNote) closestNote.hidden = empty;
    if (say) announce(none || `${places(found.length)} within ${filters.miles} miles, sorted by ${sort}.${loading ? ' Loading more.' : ''}`);

    document.dispatchEvent(new CustomEvent('fcc:compare')); // there may be new compare buttons
    document.dispatchEvent(new CustomEvent('fcc:results', { detail: { items: visible } }));
  }

  function fillForm() {
    boxes.forEach((b) => (b.checked = filters.needs.includes(b.value as Need)));
    radios.forEach((r) => (r.checked = Number(r.value) === filters.miles));
  }

  function writeUrl() {
    const url = new URL(location.href);
    const set = (key: string, value: string, standard: string) => {
      if (value === standard) url.searchParams.delete(key);
      else url.searchParams.set(key, value);
    };
    set('sort', sort, hasPlan ? 'match' : 'quality');
    set('type', filters.type, START.type);
    set('f', filters.needs.join(','), '');
    set('miles', String(filters.miles), String(START.miles));
    history.replaceState(history.state, '', url);
  }

  function change(next: Partial<Filters>) {
    filters = { ...filters, ...next };
    limit = PAGE_SIZE;
    fillForm();
    show({ animate: true });
    writeUrl();
  }

  /* ---------- Controls ---------- */

  chips.forEach((c) => c.addEventListener('click', () => change({ type: c.dataset.chipType as Filters['type'] })));

  form.addEventListener('submit', (e) => {
    const q = form.querySelector<HTMLInputElement>('input[name="q"]')!;
    if (q.value.trim() !== q.defaultValue.trim()) return; // another place: let the form load it
    e.preventDefault();
    change({
      needs: boxes.filter((b) => b.checked).map((b) => b.value as Need),
      miles: MILES.find((m) => radios.some((r) => r.checked && Number(r.value) === m)) ?? START.miles,
    });
    dialog.querySelector<HTMLElement>('[data-dialog-close]')!.click();
  });
  dialog.addEventListener('close', fillForm); // closed without applying: forget the ticks

  // These buttons go away once there are results, so focus moves on.
  const changeFromEmpty = (next: Partial<Filters>, button: HTMLElement) => {
    change(next);
    if (list.children.length > 0) list.focus();
    else if (!button.offsetParent) moreFilters.focus();
  };
  widen.addEventListener('click', () => changeFromEmpty({ miles: MILES.find((m) => m > filters.miles) ?? 30 }, widen));
  remove.addEventListener('click', () => changeFromEmpty(removal, remove));

  showMore.addEventListener('click', () => {
    const from = limit;
    limit += PAGE_SIZE;
    show();
    list.children[from]?.querySelector('a')?.focus();
  });

  sortSeg.addEventListener('fcc:seg', (e) => {
    sort = (e as CustomEvent<{ key: Sort }>).detail.key;
    limit = PAGE_SIZE;
    show({ animate: true });
    writeUrl();
  });
  $('#sort-why').hidden = hasPlan;
  if (!hasPlan) {
    sortSeg.setAttribute('aria-describedby', 'sort-why');
    sortSeg.querySelectorAll<HTMLButtonElement>('[data-key="match"], [data-key="fit"]').forEach((tab) => (tab.disabled = true));
    // Only Quality is left, so the arrow keys have nowhere to go.
    sortSeg.addEventListener('keydown', (e) => /^(Arrow|Home|End)/.test(e.key) && e.stopPropagation(), true);
  }

  // The compare tray's Clear moves focus to the first compare button. In the phone's map view,
  // or with no results, there isn't one to focus.
  document.addEventListener('click', (e) => {
    if (!(e.target instanceof Element) || !e.target.closest('[data-compare-clear]')) return;
    if (document.querySelector<HTMLElement>('[data-compare]')?.offsetParent) return;
    const tab = $('#seg-view [aria-selected="true"]');
    (tab.offsetParent ? tab : moreFilters).focus({ preventScroll: true });
  });

  // Back from making or changing a care plan, to a page the browser kept as it was.
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && JSON.stringify(plan.get()) !== JSON.stringify(answers)) location.reload();
  });

  /* ---------- The rest of the places ---------- */

  async function getChunk(key: string): Promise<SearchChunk> {
    const response = await fetch(`/data/index/${key}.json`);
    if (!response.ok) throw new Error(`Search index ${key}: ${response.status}`);
    const loaded = (await response.json()) as SearchChunk;
    loaded.items.forEach((e) => entries.set(e.slug, e));
    return loaded;
  }

  /** The smallest distance that has a place. */
  function startAtClosest() {
    const all = [...entries.values()];
    filters = { ...filters, miles: MILES.find((miles) => filterEntries(all, place, { ...filters, miles }).length > 0) ?? 30 };
    startMiles = filters.miles; // not a filter they turned on
    if (!dialog.open) fillForm(); // keep what they are ticking
  }

  async function load(key: string) {
    loading = true;
    loadError.hidden = true;
    let complete = false;
    try {
      // A place across the county line can be nearer than one in the county.
      const { neighbors, sources } = await getChunk(key);
      // Empty when the server had no places to list.
      const named = document.querySelector('[data-search-sources]');
      if (named?.textContent === '') named.textContent = `Sources: ${sources.map((s) => `${s.name}, ${formatDate(s.as_of)}`).join('; ')}. `;
      complete = (await Promise.allSettled(neighbors.map(getChunk))).every((r) => r.status === 'fulfilled');
    } catch (error) {
      console.error(error);
    }
    loading = false;
    loadError.hidden = complete;
    if (complete && closestNote && !params.has('miles') && filters.miles === START.miles) startAtClosest();
    show({ say: !complete || announcing > 0 });
  }

  $('[data-load-again]').addEventListener('click', () => {
    if (!chunk) return;
    moreFilters.focus({ preventScroll: true }); // the button goes away
    void load(chunk);
  });

  /* ---------- On load: the URL's filters and order, without motion ---------- */

  const params = new URLSearchParams(location.search);
  const needs = params.getAll('f').flatMap((f) => f.split(','));
  filters = {
    type: (['rcfe', 'snf'] as const).find((t) => t === params.get('type') && chips.length > 0) ?? START.type,
    needs: boxes.map((b) => b.value as Need).filter((need) => needs.includes(need)),
    miles: MILES.find((m) => String(m) === params.get('miles')) ?? START.miles,
  };
  fillForm();
  if (hasPlan) {
    sort = (['fit', 'quality'] as const).find((s) => s === params.get('sort')) ?? 'match';
    sortSeg.classList.remove('is-ready'); // ui-c.ts moves the indicator on the next frame: don't slide it
    sortSeg.querySelectorAll<HTMLElement>('[role="tab"]').forEach((tab) => {
      tab.setAttribute('aria-selected', String(tab.dataset.key === sort));
      tab.tabIndex = tab.dataset.key === sort ? 0 : -1;
    });
    requestAnimationFrame(() => requestAnimationFrame(() => sortSeg.classList.add('is-ready')));
  }
  loading = Boolean(chunk);
  show({ say: false });
  if (chunk) void load(chunk);
}

if (document.querySelector('[data-search]')) start();
