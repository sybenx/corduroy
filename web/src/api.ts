// Thin typed wrappers over the read endpoints the map uses.
import type { components } from './generated/api';
import { getToken } from './auth';

type S = components['schemas'];
export type Rider = S['Rider'];
export type Trip = S['Trip'];
export type Day = S['Day'];
export type Track = S['Track'];
export type LastSeen = S['LastSeen'];
export type DayStats = S['DayStats'];
export type StreamEvent = S['StreamEvent'];
export type ResortPackage = S['ResortPackage'];
export type Group = S['Group'];

/** Optional `?group=<id>` on the page URL is passed through to group-scoped reads. */
export const groupId: string | null = new URLSearchParams(location.search).get('group');

export function withGroup(path: string): string {
  if (!groupId) return path;
  return path + (path.includes('?') ? '&' : '?') + 'group=' + encodeURIComponent(groupId);
}

export class HttpError extends Error {
  constructor(public status: number, public code?: string) {
    super(`HTTP ${status}${code ? ' ' + code : ''}`);
  }
}

export async function getJson<T>(path: string, opts: { auth?: boolean } = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const token = opts.auth === false ? null : getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(path, { headers });
  if (!res.ok) {
    let code: string | undefined;
    try { code = (await res.json()).error; } catch { /* not json */ }
    // A token the server no longer knows should not block reads, which are open.
    if (res.status === 401 && token) return getJson<T>(path, { auth: false });
    throw new HttpError(res.status, code);
  }
  return res.json() as Promise<T>;
}

export const api = {
  trips: () => getJson<{ trips: Trip[] }>(withGroup('/api/trips')),
  group: () => getJson<Group>(withGroup('/api/group')),
  pkg: (resortId: string) => getJson<ResortPackage>(`/api/resorts/${encodeURIComponent(resortId)}/package`),
  day: (tripId: string, date: string, since?: string) =>
    getJson<Day>(`/api/trips/${encodeURIComponent(tripId)}/days/${date}` + (since ? `?since=${encodeURIComponent(since)}` : '')),
};

/** Resolve a package file URL (may be relative) against the page. */
export function absUrl(u: string, base: string = location.href): string {
  return new URL(u, base).href;
}
