// Loads Google's Places UI Kit when someone asks for it. Each load counts toward the bill, so never before the click.
interface MapsWindow {
  google?: { maps?: { importLibrary(name: string): Promise<unknown> } };
  fccMapsReady?: () => void;
}

const LOAD_MS = 10_000;

const maps = window as unknown as MapsWindow;

let loading: Promise<void> | undefined;

async function loadPlaces(key: string) {
  // One download at a time: on a slow connection, a second tap waits for the same one.
  loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    maps.fccMapsReady = resolve;
    script.onerror = () => {
      script.remove();
      loading = undefined;
      reject(new Error('Maps JS did not load'));
    };
    script.src = `https://maps.googleapis.com/maps/api/js?${new URLSearchParams({ key, v: 'weekly', loading: 'async', callback: 'fccMapsReady' })}`;
    document.head.append(script);
  });
  await loading;
  await maps.google?.maps?.importLibrary('places');
}

/** Essentials-tier content only. The review summary brings its own heading, disclosure and links. */
function placeDetails(placeId: string) {
  const details = document.createElement('gmp-place-details');
  const request = document.createElement('gmp-place-details-place-request');
  request.setAttribute('place', placeId);
  const parts = ['gmp-place-rating', 'gmp-place-review-summary', 'gmp-place-attribution'];
  details.append(request, ...parts.map((tag) => document.createElement(tag)));
  return details;
}

for (const box of document.querySelectorAll<HTMLElement>('[data-google-box]')) {
  const show = box.querySelector<HTMLButtonElement>('[data-google-show]');
  const status = box.querySelector<HTMLElement>('[data-google-status]');
  const result = box.querySelector<HTMLElement>('[data-google-result]');
  const { placeId, key } = box.dataset;
  if (!show || !status || !result || !placeId || !key) continue;

  let timer = 0;
  let tries = 0;

  const fail = () => {
    clearTimeout(timer);
    tries++; // anything from this try that still arrives is too late
    const hadFocus = result.contains(document.activeElement);
    result.replaceChildren();
    status.textContent = 'Google’s reviews didn’t load. Try again, or see them on Google Maps.';
    show.hidden = false;
    if (hadFocus) show.focus();
  };

  show.hidden = false;
  show.addEventListener('click', () => {
    status.textContent = 'Loading from Google.';
    // Move focus first: hiding the focused button would drop it to the top of the page.
    result.focus({ preventScroll: true });
    show.hidden = true;
    const current = ++tries;
    const failed = () => {
      if (current === tries) fail();
    };
    timer = window.setTimeout(failed, LOAD_MS);
    loadPlaces(key).then(() => {
      if (current !== tries) return;
      const details = placeDetails(placeId);
      details.addEventListener('gmp-load', () => {
        if (current !== tries) return;
        clearTimeout(timer);
        status.textContent = '';
      });
      details.addEventListener('gmp-error', failed);
      result.replaceChildren(details);
    }, failed);
  });
}
