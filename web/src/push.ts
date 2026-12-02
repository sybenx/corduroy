// Chat alerts through web push. On iPhone this only exists in the
// home-screen app (iOS 16.4 and later), where PushManager shows up; in a
// Safari tab it is absent and the offer is never shown.
import { api } from './api';
import { getToken } from './auth';
import { swRegistration } from './offline';

export function pushSupported(): boolean {
  return typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;
}

export function isIphone(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export function isHomeScreenApp(): boolean {
  return window.matchMedia?.('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

export function pushState(): 'on' | 'off' | 'blocked' | 'unsupported' {
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  try { if (localStorage.getItem('corduroy.push') === 'on' && Notification.permission === 'granted') return 'on'; } catch { /* fine */ }
  return 'off';
}

function keyBytes(b64url: string): Uint8Array {
  const pad = '='.repeat((4 - (b64url.length % 4)) % 4);
  const raw = atob((b64url + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** One tap: ask, subscribe, tell the server. Returns a short result for the UI. */
export async function enablePush(): Promise<'on' | 'blocked' | 'failed'> {
  if (!pushSupported() || !getToken()) return 'failed';
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') return perm === 'denied' ? 'blocked' : 'failed';
  try {
    const reg = await swRegistration();
    if (!reg) return 'failed';
    const { public_key } = await api.vapidKey();
    const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(public_key) as BufferSource }));
    await api.setPush(sub.toJSON());
    try { localStorage.setItem('corduroy.push', 'on'); } catch { /* fine */ }
    return 'on';
  } catch (e) {
    console.warn('push', e);
    return 'failed';
  }
}
