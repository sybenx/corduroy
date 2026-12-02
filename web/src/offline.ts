// Service worker hookup: register it, hand it the resort package to keep,
// and say once when the map is saved for use without signal.
import type { ResortPackage } from './api';
import { toast, update } from './store';

let registration: Promise<ServiceWorkerRegistration | null> = Promise.resolve(null);

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !import.meta.env.PROD) return;
  registration = navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((e) => {
    console.warn('service worker', e);
    return null;
  });
  navigator.serviceWorker.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg?.type === 'package-cached' && msg.done && msg.fetched > 0) {
      toast('Map saved. It works without signal now.');
    }
    if (msg?.type === 'open-chat') update({ panel: 'chat' });
  });
  // Hand over what this first visit already loaded, so the next open works offline.
  void navigator.serviceWorker.ready.then((reg) => {
    setTimeout(() => {
      const urls = performance.getEntriesByType('resource').map((e) => e.name).filter((u) => /\/(assets|glyphs|icons)\//.test(u));
      reg.active?.postMessage({ type: 'cache-urls', urls });
    }, 4000);
  });
}

export async function swRegistration(): Promise<ServiceWorkerRegistration | null> {
  const reg = await registration;
  if (!reg) return null;
  return navigator.serviceWorker.ready;
}

/** Ask the service worker to keep this package's files (whole) for offline use. */
export function cachePackage(pkg: ResortPackage) {
  void (async () => {
    const reg = await swRegistration();
    const sw = reg?.active ?? navigator.serviceWorker?.controller;
    sw?.postMessage({ type: 'cache-package', manifest: pkg });
  })();
}
