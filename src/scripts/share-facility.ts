// Step 1: finds the place by name. Choosing another place starts the draft over,
// so ratings of one home never end up on another.
import type { SearchIndexEntry } from '../lib/models/pages';
import { bill, share, type ShareDraft } from '../lib/store/session';
import { $, picked, shareStep } from './share-draft';

type Facility = ShareDraft['facility'];

const WAIT_MS = 250;
const LOOKUP_MS = 8000;
const OFFLINE = 'We couldn’t look that up. Check your connection, then try again.';

const input = $('fac');
const status = $('fac-status');
const results = $('fac-results');
const chosen = $('fac-chosen');
const asked = new URLSearchParams(location.search).get('f');

/** The place already filled in, from the address or the draft. */
let current: Facility | null = null;
let typed = false;
let search = new AbortController();

async function getItems<T>(url: string, signal: AbortSignal): Promise<T[]> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return ((await response.json()) as { items: T[] }).items;
}

async function lookUp(slug: string): Promise<Facility | null> {
  const [card] = await getItems<SearchIndexEntry>(`/api/facilities?slugs=${encodeURIComponent(slug)}`, AbortSignal.timeout(LOOKUP_MS));
  return card ? { slug: card.slug, name: card.name, city: card.city, kind: card.kind, capacity: card.capacity } : null;
}

function showCurrent(facility: Facility | null) {
  current = facility;
  chosen.hidden = !facility;
  if (!facility) return;
  input.value = facility.name;
  chosen.querySelector('strong')!.textContent = facility.name;
  chosen.querySelector('span')!.textContent = `${facility.city}. ${facility.kind === 'snf' ? 'Nursing home' : 'Assisted living'}.`;
}

function showResults(places: { label: string; href: string }[]) {
  results.hidden = places.length === 0;
  results.querySelector('.choices')!.replaceChildren(
    ...places.map(({ label, href }) => {
      const choice = document.createElement('label');
      choice.className = 'choice';
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'facility';
      radio.value = href.replace('/facility/', '');
      const text = document.createElement('span');
      text.textContent = label;
      choice.append(radio, text);
      return choice;
    }),
  );
}

input.addEventListener('input', () => {
  typed = true;
  search.abort();
  search = new AbortController();
  const { signal } = search;
  showCurrent(null);
  showResults([]);
  status.textContent = '';
  const q = input.value.trim();
  if (q.length < 2) return;
  setTimeout(async () => {
    if (signal.aborted) return;
    try {
      const items = await getItems<{ kind: string; label: string; href: string }>(`/api/places/suggest?q=${encodeURIComponent(q)}`, signal);
      const places = items.filter((item) => item.kind === 'facility');
      showResults(places);
      status.textContent =
        places.length > 0
          ? `${places.length} ${places.length === 1 ? 'place' : 'places'} found.`
          : 'No place found yet. Keep typing, or try the most unusual word in its name.';
    } catch {
      if (!signal.aborted) status.textContent = OFFLINE;
    }
  }, WAIT_MS);
});

shareStep({
  saveChanges: false,
  fill({ facility }) {
    if (typed) return; // the Back button brought the page back as it was
    if (!asked || asked === facility?.slug) {
      showCurrent(facility ?? null);
      return;
    }
    lookUp(asked).then(
      (found) => {
        if (!typed) showCurrent(found);
      },
      () => {}, // they can still type the name
    );
  },
  async read() {
    const problem = (message: string) => ({ fields: {}, problems: [{ field: 'fac', message }] });
    const slug = picked('facility') ?? current?.slug;
    if (!slug) return problem('Type the name, then pick the place from the list');
    let facility = current;
    try {
      facility ??= await lookUp(slug);
    } catch {
      return problem(OFFLINE);
    }
    if (!facility) return problem('We can’t find that place. Pick another from the list');
    if (share.get().facility?.slug !== facility.slug) {
      share.clear();
      bill.clear();
    }
    return { fields: { facility }, problems: [] };
  },
});

if (asked) document.querySelector<HTMLAnchorElement>('.back-link')!.href = `/facility/${encodeURIComponent(asked)}#families`;
