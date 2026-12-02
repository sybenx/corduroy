// Offline: register the service worker, keep the resort package's files, and
// say "Map saved" only once a reload with no signal would really work.
import type { ResortPackage } from './api';
import { keepTrying } from './retry';
import { toast, update } from './store';

let registration: Promise<ServiceWorkerRegistration | null> = Promise.resolve(null);
let primer: (() => Promise<unknown>) | null = null;

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !import.meta.env.PROD) return;
  registration = navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((e) => {
    console.warn('service worker', e);
    return null;
  });
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'open-chat') update({ panel: 'chat' });
  });
  // Hand over what this first visit already loaded, so the next open works offline.
  void navigator.serviceWorker.ready.then(() => setTimeout(() => void saveShell(), 4000));
}

/**
 * Ask the worker to keep the scripts, styles and font this page loaded
 * before it was in charge (the map code is loaded on demand, so the worker's
 * install can't see it). Resolves once they are saved.
 */
async function saveShell(): Promise<boolean> {
  const reg = await swRegistration();
  const sw = reg?.active;
  if (!sw) return false;
  const urls = performance.getEntriesByType('resource').map((e) => e.name).filter((u) => /\/(assets|glyphs|icons)\//.test(u));
  const prune = !document.documentElement.classList.contains('page');
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => resolve(false), 20_000);
    ch.port1.onmessage = () => { clearTimeout(t); resolve(true); };
    sw.postMessage({ type: 'cache-urls', urls, prune }, [ch.port2]);
  });
}

export async function swRegistration(): Promise<ServiceWorkerRegistration | null> {
  const reg = await registration;
  if (!reg) return null;
  return navigator.serviceWorker.ready;
}

/** The map's data loads (trips, chat, the day...), run again through the worker so it keeps copies. */
export function setPrimer(fn: () => Promise<unknown>) {
  primer = fn;
}

/** Resolves true once the service worker controls this page (it claims it on first install). */
function whenControlled(timeoutMs = 20_000): Promise<boolean> {
  if (!('serviceWorker' in navigator)) return Promise.resolve(false);
  if (navigator.serviceWorker.controller) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(!!navigator.serviceWorker.controller), timeoutMs);
    navigator.serviceWorker.addEventListener('controllerchange', () => { clearTimeout(t); resolve(true); }, { once: true });
  });
}

let saving: string | null = null;

/**
 * Keep every file of this package (whole) in `corduroy-pkg-<resort>-<version>`,
 * fetched from the page (a long download inside a worker message can be cut
 * short). Older versions of the same resort are dropped.
 */
export function cachePackage(pkg: ResortPackage) {
  if (!('caches' in window) || !window.isSecureContext || !import.meta.env.PROD) return;
  const name = `corduroy-pkg-${pkg.resort.id}-${pkg.version}`;
  if (saving === name) return;
  saving = name;
  void (async () => {
    const urls = Object.values(pkg.files).filter(Boolean).map((f) => new URL(f!.url, location.href).href);
    urls.push(new URL(`/api/resorts/${pkg.resort.id}/package`, location.href).href);
    let fetched = 0;
    const done = await keepTrying(async () => {
      const cache = await caches.open(name);
      for (const u of urls) {
        if (await cache.match(u)) continue;
        const res = await fetch(u, { cache: 'no-store' });
        if (res.status !== 200) throw new Error(`package file ${res.status}`);
        await cache.put(u, res);
        fetched++;
      }
      return true;
    }, { label: 'save package', stillWanted: () => saving === name });
    if (!done) return;
    for (const k of await caches.keys()) {
      if (k.startsWith(`corduroy-pkg-${pkg.resort.id}-`) && k !== name) await caches.delete(k);
    }
    try { await navigator.storage?.persist?.(); } catch { /* fine */ }
    // The trip, chat and day were fetched before the worker was in charge;
    // fetch them again through it so a reload with no signal has them too.
    if (!(await whenControlled())) return;
    try { await primer?.(); } catch { return; }
    if (!(await saveShell())) return;
    if (fetched > 0) toast('Map saved. It works without signal now.');
  })();
}
