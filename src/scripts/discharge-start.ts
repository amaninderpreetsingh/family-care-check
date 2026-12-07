// /discharge: gets the names from a photo or the text box, then goes to /discharge/check.
// The photo is read on this device. It is never uploaded or saved.
import { resizePhoto } from '../lib/discharge/resize';
import { readNames } from '../lib/discharge/vision';
import { discharge, type DischargeName } from '../lib/store/session';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const camera = $<HTMLInputElement>('photo-camera');
const saved = $<HTMLInputElement>('photo-saved');
const status = $('photo-status');
const unreadable = $('photo-unreadable');
const typed = $<HTMLDetailsElement>('typed');
const form = $<HTMLFormElement>('typed-form');
const names = $<HTMLTextAreaElement>('names');

const typedNames = () => names.value.split('\n');

/** The saved list when the page was shown. */
let shown: DischargeName[] = [];

/** A name already on the list keeps the place the family confirmed, even if it was edited and changed back. */
function save(list: string[]): boolean {
  const before = [...(discharge.get().names ?? []), ...shown];
  const unique = [...new Set(list.map((name) => name.trim()).filter(Boolean))];
  return discharge.update({
    names: unique.map((raw_name) => before.find((n) => n.raw_name === raw_name) ?? { raw_name, slug: null }),
  });
}

function check(list: string[]) {
  if (save(list)) location.assign('/discharge/check');
  else {
    const message = 'Your browser didn’t save the list. Allow site data for this site, then try again.';
    document.dispatchEvent(new CustomEvent('fcc:toast', { detail: { message } }));
  }
}

let reading = false;
let lastUsed = camera;
function choose(input: HTMLInputElement) {
  if (reading) return;
  lastUsed = input;
  input.click();
}

async function read(input: HTMLInputElement) {
  const photo = input.files?.[0];
  if (!photo || reading) return;
  reading = true;
  unreadable.hidden = true;
  status.textContent = 'Reading the photo. This can take a minute.';
  const found = await resizePhoto(photo)
    .then(readNames)
    .catch(() => null);
  reading = false;
  status.textContent = '';
  input.value = ''; // so the same photo can be chosen again
  if (found?.length) {
    // Added to the names in the box, because a hospital list can run to several pages.
    check([...typedNames(), ...found]);
  } else {
    unreadable.hidden = false;
    unreadable.scrollIntoView({ block: 'nearest' });
  }
}

for (const input of [camera, saved]) input.addEventListener('change', () => void read(input));
$('take-photo').addEventListener('click', () => choose(camera));
$('choose-photo').addEventListener('click', () => choose(saved));
$('try-again').addEventListener('click', () => choose(lastUsed));
$('type-instead').addEventListener('click', () => {
  typed.open = true;
  names.focus();
});

// Saved while typing, so leaving the page never loses a name.
names.addEventListener('input', () => save(typedNames()));
form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (names.value.trim()) check(typedNames());
  else {
    names.value = ''; // spaces alone would pass "required"
    form.reportValidity();
  }
});

function fill() {
  const list = discharge.get().names;
  shown = list ?? [];
  if (!list) return;
  names.value = list.map((n) => n.raw_name).join('\n');
  if (list.length) typed.open = true;
}
// Also runs when the Back button brings this page back.
addEventListener('pageshow', fill);
// A page the browser loaded ahead of time may show an older list.
document.addEventListener('prerenderingchange', fill);
