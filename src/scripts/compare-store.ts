// Places picked to compare: up to 4 facility slugs, kept in localStorage.
// Every change dispatches `fcc:compare` on document.
const KEY = 'fcc-compare';
export const COMPARE_MAX = 4;

// Used only when the browser blocks or refuses storage.
let unsaved: string[] | null = null;

function toast(message: string) {
  document.dispatchEvent(new CustomEvent('fcc:toast', { detail: { message } }));
}

export function readCompare(): string[] {
  if (unsaved) return unsaved;
  try {
    const list: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    if (!Array.isArray(list)) return [];
    const slugs = list.filter((s): s is string => typeof s === 'string' && /^[a-z0-9-]+$/.test(s));
    return [...new Set(slugs)].slice(0, COMPARE_MAX);
  } catch {
    return [];
  }
}

function write(slugs: string[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(slugs));
    unsaved = null;
  } catch {
    unsaved = slugs;
  }
  document.dispatchEvent(new CustomEvent('fcc:compare'));
}

export function toggleCompare(slug: string, name: string) {
  const slugs = readCompare();
  if (slugs.includes(slug)) {
    write(slugs.filter((s) => s !== slug));
    toast(`${name} removed from compare.`);
  } else if (slugs.length >= COMPARE_MAX) {
    toast(`You can compare up to ${COMPARE_MAX} places. Remove one first.`);
  } else {
    write([...slugs, slug]);
    toast(`${name} added to compare (${slugs.length + 1} of ${COMPARE_MAX}).`);
  }
}

export function clearCompare() {
  write([]);
  toast('Compare list cleared.');
}
