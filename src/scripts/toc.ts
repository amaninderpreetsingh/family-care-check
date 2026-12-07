// "On this page" is always open on a wide screen, where it can't be tapped. Also after the window is widened.
const wide = matchMedia('(min-width: 60rem)');

function openWide() {
  if (wide.matches) document.querySelectorAll<HTMLDetailsElement>('[data-open-desktop]').forEach((d) => (d.open = true));
}

openWide();
wide.addEventListener('change', openWide);
