// Runs before the first paint, so a saved text size, theme or motion choice never flashes.
// src/scripts/chrome.ts saves the choices and uses the same keys.
(function () {
  const root = document.documentElement;
  let dark = matchMedia('(prefers-color-scheme: dark)').matches;
  try {
    const size = localStorage.getItem('site-text-size');
    if (size === '125' || size === '150') root.style.fontSize = size + '%';
    const theme = localStorage.getItem('site-theme');
    if (theme === 'dark' || theme === 'light') dark = theme === 'dark';
    if (localStorage.getItem('site-motion') === 'reduce') root.setAttribute('data-motion', 'reduce');
  } catch {
    // Storage is blocked: follow the device.
  }
  if (dark) root.setAttribute('data-theme', 'dark');

  // No page-to-page motion when the device or the Aa panel asks for less.
  function skip(e) {
    const reduced = root.getAttribute('data-motion') === 'reduce' || matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (e.viewTransition && reduced) e.viewTransition.skipTransition();
  }
  addEventListener('pagereveal', skip);
  addEventListener('pageswap', skip);
})();
