// App state: one plain object, change listeners batched per animation frame.
import type { DayStats, LastSeen, ResortPackage, Rider, Track, Trip } from './api';
import type { StreamStatus } from './stream';

export interface RiderTrack {
  t: number[];
  lat: number[];
  lon: number[];
  alt: (number | null)[];
  spd: (number | null)[];
}

export type Phase = 'loading' | 'ready' | 'no-trip' | 'error';

export interface State {
  phase: Phase;
  trip: Trip | null;
  pkg: ResortPackage | null;
  date: string | null;
  cursor: string | null;
  riders: Map<string, Rider>;
  lastSeen: Map<string, LastSeen>;
  tracks: Map<string, RiderTrack>;
  stats: Map<string, DayStats>;
  stream: StreamStatus;
  /** server clock minus local clock, ms */
  clockSkew: number;
  selected: string | null;
  following: boolean;
  /** bumps whenever track geometry changes */
  tracksRev: number;
}

export const state: State = {
  phase: 'loading',
  trip: null,
  pkg: null,
  date: null,
  cursor: null,
  riders: new Map(),
  lastSeen: new Map(),
  tracks: new Map(),
  stats: new Map(),
  stream: 'connecting',
  clockSkew: 0,
  selected: null,
  following: false,
  tracksRev: 0,
};

type Listener = () => void;
const listeners = new Set<Listener>();
let scheduled = false;

export function subscribe(f: Listener): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

export function changed() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    listeners.forEach((f) => f());
  });
}

export function update(patch: Partial<State>) {
  Object.assign(state, patch);
  changed();
}

export const serverNow = () => Date.now() + state.clockSkew;

/** Merge points into a rider's track, keeping it sorted by time with no repeats. */
export function mergeTrack(riderId: string, inc: Pick<Track, 't' | 'lat' | 'lon' | 'alt' | 'spd'>) {
  if (!inc.t.length) return;
  let cur = state.tracks.get(riderId);
  if (!cur) {
    cur = { t: [], lat: [], lon: [], alt: [], spd: [] };
    state.tracks.set(riderId, cur);
  }
  const last = cur.t.length ? cur.t[cur.t.length - 1] : -Infinity;
  if (inc.t[0] > last) {
    // Common case: new points after the end.
    for (let i = 0; i < inc.t.length; i++) {
      if (i > 0 && inc.t[i] <= inc.t[i - 1]) continue;
      cur.t.push(inc.t[i]); cur.lat.push(inc.lat[i]); cur.lon.push(inc.lon[i]);
      cur.alt.push(inc.alt[i] ?? null); cur.spd.push(inc.spd[i] ?? null);
    }
  } else {
    const byT = new Map<number, number>();
    const rows: [number, number, number, number | null, number | null][] = [];
    for (let i = 0; i < cur.t.length; i++) { byT.set(cur.t[i], rows.length); rows.push([cur.t[i], cur.lat[i], cur.lon[i], cur.alt[i], cur.spd[i]]); }
    for (let i = 0; i < inc.t.length; i++) {
      const row: [number, number, number, number | null, number | null] = [inc.t[i], inc.lat[i], inc.lon[i], inc.alt[i] ?? null, inc.spd[i] ?? null];
      const at = byT.get(inc.t[i]);
      if (at !== undefined) rows[at] = row; // later data for the same instant wins
      else { byT.set(inc.t[i], rows.length); rows.push(row); }
    }
    rows.sort((a, b) => a[0] - b[0]);
    cur.t = rows.map((r) => r[0]); cur.lat = rows.map((r) => r[1]); cur.lon = rows.map((r) => r[2]);
    cur.alt = rows.map((r) => r[3]); cur.spd = rows.map((r) => r[4]);
  }
  state.tracksRev++;
}
