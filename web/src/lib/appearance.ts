import { useSyncExternalStore } from 'react';

const preference = 'workbench.appearance';
let ink = true;
try { ink = localStorage.getItem(preference) !== 'orbit'; } catch { /* session only */ }

export function isInk() { return ink; }

function paintTheme() {
  const root = document.documentElement;
  root.dataset.art = ink ? 'ink' : 'orbit';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', ink ? '#100f0e' : '#090b1b');
}
paintTheme();

const listeners = new Set<() => void>();
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export const useInk = () => useSyncExternalStore(subscribe, isInk);

function apply(next: boolean) {
  if (next === ink) return;
  ink = next;
  paintTheme();
  listeners.forEach(fn => fn());
}

export function toggleArt() {
  apply(!ink);
  try { localStorage.setItem(preference, ink ? 'ink' : 'orbit'); } catch { /* session only */ }
}
window.addEventListener('storage', e => {
  if (e.key === preference) apply(e.newValue !== 'orbit');
});
