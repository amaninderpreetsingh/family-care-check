// Numbered pins for the places on screen, linked to their cards. MapLibre loads when the map first shows.
import type { LngLatLike, Map as MapLibreMap, Marker } from 'maplibre-gl';
import cssUrl from 'maplibre-gl/dist/maplibre-gl.css?url';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import type { SearchIndexEntry } from '../lib/models/pages';

const STYLE = 'https://tiles.openfreemap.org/styles/liberty';
const CLOSE = '<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-close"/></svg>';

function addStylesheet(href: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href });
    link.onload = () => resolve();
    link.onerror = () => reject(new Error(`Could not load ${href}`));
    document.head.append(link);
  });
}

async function loadMapLibre() {
  // The CSS goes in by URL, because Astro moves import('x.css') into the page's head.
  const [maplibre] = await Promise.all([import('maplibre-gl'), addStylesheet(cssUrl)]);
  maplibre.setWorkerUrl(workerUrl);
  return maplibre;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function scoreText({ quality, stars }: SearchIndexEntry): string {
  if (quality !== null) return `draft score ${quality}`;
  return stars === null ? 'no score yet' : `${stars} Medicare ${stars === 1 ? 'star' : 'stars'}`;
}

function start(root: HTMLElement) {
  const canvas = root.querySelector<HTMLElement>('[data-map-canvas]')!;
  const preview = root.querySelector<HTMLElement>('[data-map-preview]')!;
  const error = root.querySelector<HTMLElement>('[data-map-error]')!;
  const center: LngLatLike = [Number(root.dataset.lng), Number(root.dataset.lat)];

  let maplibre: Awaited<ReturnType<typeof loadMapLibre>> | undefined;
  let map: MapLibreMap | undefined;
  let items: SearchIndexEntry[] = [];
  let state: 'waiting' | 'loading' | 'ready' | 'failed' = 'waiting';
  let visible = false;
  let stale = true; // the pins don't match `items` yet
  const pins = new Map<string, { marker: Marker; button: HTMLButtonElement }>();

  /* ---------- Hover or focus on a pin or its card lights up both ---------- */

  const LINKED = '#results [data-slug], .pin[data-slug]';
  let hovered: string | undefined;
  let focused: string | undefined;
  let selected: string | undefined;

  function paint() {
    for (const node of document.querySelectorAll<HTMLElement>(LINKED)) {
      const { slug } = node.dataset;
      node.classList.toggle('is-hot', slug === hovered || slug === focused);
      if (node.matches('.pin')) node.setAttribute('aria-pressed', String(slug === selected));
      else node.classList.toggle('is-selected', slug === selected);
    }
  }
  const slugAt = (target: EventTarget | null) =>
    target instanceof Element ? target.closest<HTMLElement>(LINKED)?.dataset.slug : undefined;

  document.addEventListener('mouseover', (e) => {
    const slug = slugAt(e.target);
    if (slug === hovered) return;
    hovered = slug;
    paint();
  });
  document.addEventListener('focusin', (e) => {
    focused = slugAt(e.target);
    paint();
  });
  document.addEventListener('focusout', () => {
    focused = undefined;
    paint();
  });

  /* ---------- Choosing a pin selects its card and previews it on the map ---------- */

  /** Moves the map if the pin is off its edge, or under the preview or the zoom buttons. */
  function keepInView(slug: string) {
    const pin = pins.get(slug);
    if (!pin || !map) return;
    const area = canvas.getBoundingClientRect();
    const box = pin.button.getBoundingClientRect();
    const covered = preview.hidden ? 0 : area.bottom - preview.getBoundingClientRect().top;
    const zoom = canvas.querySelector('.maplibregl-ctrl-group')?.getBoundingClientRect();
    const underZoom = zoom !== undefined && box.left < zoom.right && box.top < zoom.bottom;
    const inside =
      !underZoom && box.left >= area.left && box.right <= area.right && box.top >= area.top && box.bottom <= area.bottom - covered;
    if (!inside) map.easeTo({ center: pin.marker.getLngLat(), offset: [-pin.marker.getOffset().x, -covered / 2] });
  }

  function clear() {
    selected = undefined;
    preview.classList.remove('is-open');
    preview.hidden = true;
    preview.replaceChildren();
    paint();
  }

  function dismiss() {
    const pin = selected && pins.get(selected);
    clear();
    if (pin) pin.button.focus();
  }

  function select(slug: string) {
    const again = slug === selected;
    clear();
    const i = items.findIndex((e) => e.slug === slug);
    const entry = items[i];
    if (again || !entry) return;
    selected = slug;

    const card = document.querySelector(`#results [data-slug="${CSS.escape(slug)}"]`);
    const score = scoreText(entry);
    const link = el('a', '', 'See full record');
    link.href = `/facility/${slug}`;
    link.append(el('span', 'sr-only', `: ${entry.name}`));
    const summary = el('div', 'card-sum');
    summary.append(
      el('p', 'card-sum__meta', card?.querySelector('.rcard__meta')?.textContent ?? entry.type_line),
      el('p', 'card-sum__t', entry.name),
      el('p', '', `${score.charAt(0).toUpperCase()}${score.slice(1)}${entry.quality === null ? '' : ' out of 100'}.`),
    );
    const headline = card?.querySelector('.badge')?.cloneNode(true);
    if (headline) summary.append(headline);
    summary.append(link);

    const close = el('button', 'map__preview-close');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close preview');
    close.innerHTML = CLOSE;
    close.addEventListener('click', dismiss);

    preview.hidden = false;
    preview.replaceChildren(el('span', 'map__preview-num', String(i + 1)), summary, close);
    void preview.offsetHeight; // so it fades in
    preview.classList.add('is-open');
    paint();
    preview.scrollIntoView({ block: 'nearest' }); // the map can reach below the screen
    keepInView(slug);
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && selected && preview.offsetParent && !document.querySelector('dialog[open]')) dismiss();
  });

  /* ---------- Pins ---------- */

  function draw() {
    if (!maplibre || !map) return;
    stale = false;
    const hadFocus = [...pins].find(([, { button }]) => button === document.activeElement)?.[0];
    pins.forEach(({ marker }) => marker.remove());
    pins.clear();

    const bounds = new maplibre.LngLatBounds();
    const atAddress = new Map<string, number>();
    for (const [i, e] of items.entries()) {
      if (e.lat === null || e.lng === null) continue;
      const button = el('button', `pin pin--${e.kind === 'snf' ? 'nh' : 'al'}`, String(i + 1));
      button.type = 'button';
      button.dataset.slug = e.slug;
      button.setAttribute('aria-label', `${i + 1}: ${e.name}, ${scoreText(e)}`);
      button.addEventListener('click', () => select(e.slug));
      // Only for the keyboard: moving the map under a mouse press would lose the click.
      button.addEventListener('focus', () => button.matches(':focus-visible') && keepInView(e.slug));

      // MapLibre positions the holder, which leaves the pin's own transform to the CSS.
      const holder = el('div', 'map__pin');
      holder.style.setProperty('--pin-order', String(items.length - i)); // the first places on top
      holder.append(button);

      // Places at the same address stand side by side.
      const address = `${e.lat},${e.lng}`;
      const before = atAddress.get(address) ?? 0;
      atAddress.set(address, before + 1);
      const at: LngLatLike = [e.lng, e.lat];
      const marker = new maplibre.Marker({ element: holder, offset: [before * 52, 0] }).setLngLat(at).addTo(map);
      pins.set(e.slug, { marker, button });
      bounds.extend(at);
    }

    map.resize(); // it may have been hidden
    if (bounds.isEmpty()) map.jumpTo({ center, zoom: 12 });
    else map.fitBounds(bounds, { padding: { top: 70, bottom: 30, left: 80, right: 50 }, maxZoom: 14, animate: false });

    const number = items.findIndex((e) => e.slug === selected) + 1;
    if (!number) clear();
    else preview.querySelector('.map__preview-num')!.textContent = String(number);
    paint();
    if (selected) keepInView(selected);
    if (hadFocus) pins.get(hadFocus)?.button.focus({ preventScroll: true });
  }

  /* ---------- Loading ---------- */

  function fail(reason: unknown) {
    console.error(reason);
    state = 'failed';
    map?.remove();
    map = undefined;
    canvas.hidden = true;
    error.hidden = false;
  }

  async function load() {
    state = 'loading';
    try {
      maplibre = await loadMapLibre();
      map = new maplibre.Map({
        container: canvas,
        style: STYLE,
        center,
        zoom: 12,
        attributionControl: false, // MapPanel shows it, always in full
        dragRotate: false,
        touchPitch: false,
        // One finger scrolls the page and two move the map, so nobody gets stuck in it.
        cooperativeGestures: matchMedia('(pointer: coarse)').matches,
      });
    } catch (reason) {
      fail(reason); // no connection, or no WebGL
      return;
    }
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    map.addControl(new maplibre.NavigationControl({ showCompass: false }), 'top-left');
    map.on('error', (e) => {
      // A missing tile leaves a gap. Without the style there is no map at all.
      if (state === 'loading') fail(e.error);
      else console.warn(e.error);
    });
    map.once('style.load', () => {
      state = 'ready';
      update();
    });
  }

  function update() {
    if (!visible) return;
    if (state === 'waiting') void load();
    else if (state === 'ready' && stale) draw();
  }

  document.addEventListener('fcc:results', (e) => {
    items = (e as CustomEvent<{ items: SearchIndexEntry[] }>).detail.items;
    stale = true;
    update();
  });
  new IntersectionObserver((entries) => {
    visible = entries.at(-1)!.isIntersecting;
    update();
  }).observe(root);
}

const root = document.querySelector<HTMLElement>('[data-map]');
if (root) start(root);
