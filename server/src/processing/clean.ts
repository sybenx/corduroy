// Input cleaning: validate fixes, drop duplicates and spikes per source, and
// merge sources with Garmin over phone over OwnTracks.
import { makeProjection, median, projX, projY, type Projection } from './geo.js';
// (median is used by the local fit below)
import type { ProcPoint, Src } from './index.js';
import { P, type AltQ } from './params.js';

export const RANK: Record<Src, number> = { garmin: 0, phone: 1, owntracks: 2 };
export const SRC_BY_RANK: Src[] = ['garmin', 'phone', 'owntracks'];

/** One cleaned fix. Missing numbers are NaN. */
export interface Fix {
  t: number;
  lat: number;
  lon: number;
  x: number;
  y: number;
  gpsAlt: number;
  p: number;
  spd: number;
  acc: number;
  /** Accuracy used for weighting: reported, else assumed. */
  accEff: number;
  src: Src;
  rank: number;
  /** Best altitude so far (calibrated barometer, Garmin, or GPS). */
  alt: number;
  altQ: AltQ;
  orig: ProcPoint;
}

export interface CleanStats {
  input: number;
  invalid: number;
  inaccurate: number;
  duplicates: number;
  spikes: number;
  covered: number;
}

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Validates and projects fixes. Returns them sorted by time, best first on ties. */
export function sanitize(points: readonly ProcPoint[], stats: CleanStats): { fixes: Fix[]; proj: Projection | null } {
  const ok: ProcPoint[] = [];
  for (const p of points) {
    if (!p || !fin(p.t) || !fin(p.lat) || !fin(p.lon)) continue;
    if (p.t <= 0 || p.lat < -90 || p.lat > 90 || p.lon < -180 || p.lon > 180) continue;
    if (p.lat === 0 && p.lon === 0) continue;
    ok.push(p);
  }
  stats.invalid += points.length - ok.length;
  if (!ok.length) return { fixes: [], proj: null };

  const proj = makeProjection(median(ok.map((p) => p.lat)), median(ok.map((p) => p.lon)));
  const fixes: Fix[] = [];
  for (const p of ok) {
    const src: Src = p.src === 'garmin' || p.src === 'owntracks' ? p.src : 'phone';
    const acc = fin(p.acc) && p.acc > 0 ? p.acc : NaN;
    if (acc > P.ACC_MAX) {
      stats.inaccurate++;
      continue;
    }
    const alt = fin(p.alt) && p.alt >= P.ALT_MIN && p.alt <= P.ALT_MAX ? p.alt : NaN;
    const pr = fin(p.p) && p.p >= P.P_MIN_HPA && p.p <= P.P_MAX_HPA ? p.p : NaN;
    // OwnTracks reports a missing speed as 0, so a zero from it means nothing.
    let spd = fin(p.spd) && p.spd >= 0 && p.spd <= P.SPD_MAX ? p.spd : NaN;
    if (src === 'owntracks' && spd === 0) spd = NaN;
    fixes.push({
      t: Math.round(p.t),
      lat: p.lat,
      lon: p.lon,
      x: projX(proj, p.lon),
      y: projY(proj, p.lat),
      gpsAlt: alt,
      p: pr,
      spd,
      acc,
      accEff: Number.isNaN(acc) ? (src === 'garmin' ? P.ACC_UNKNOWN_GARMIN : P.ACC_UNKNOWN) : Math.max(acc, 2),
      src,
      rank: RANK[src],
      alt: NaN,
      altQ: 0,
      orig: p,
    });
  }
  fixes.sort((a, b) => a.t - b.t || a.rank - b.rank || a.accEff - b.accEff);

  // Same source and time twice: keep the first (most accurate).
  const out: Fix[] = [];
  const lastT = [-1, -1, -1];
  for (const f of fixes) {
    if (lastT[f.rank] === f.t) {
      stats.duplicates++;
      continue;
    }
    lastT[f.rank] = f.t;
    out.push(f);
  }
  return { fixes: out, proj };
}

/** Splits fixes by source, keeping time order. */
export function bySource(fixes: Fix[]): Fix[][] {
  const out: Fix[][] = [[], [], []];
  for (const f of fixes) out[f.rank].push(f);
  return out;
}

function consistent(a: Fix, b: Fix): boolean {
  const dt = (b.t - a.t) / 1000;
  const d = Math.hypot(b.x - a.x, b.y - a.y);
  return d <= P.V_MAX * dt + Math.max(P.SPIKE_SLACK_MIN, P.SPIKE_ACC_FACTOR * (a.accEff + b.accEff));
}

/**
 * Removes position spikes from one source's fixes (sorted by time).
 *
 * 1. Local fit (dense data): each fix against the median of its neighbours
 *    within LOCAL_WIN_S, moved along by their median velocity. Spikes never
 *    vote for each other, so bursts of a few bad fixes go, and the good
 *    fixes beside them stay.
 * 2. Chains (any density): consecutive fixes that could physically follow
 *    each other. Runs of short chains that the track leaves and returns from
 *    are spikes; so is a short chain at either end that disagrees with a
 *    longer neighbour.
 */
export function despike(fixes: Fix[], stats: CleanStats): Fix[] {
  if (fixes.length < 3) return fixes;
  let out = fixes;
  for (let pass = 0; pass < 2; pass++) {
    const bad = localOutliers(out);
    let removed = 0;
    for (const b of bad) removed += b;
    if (!removed) break;
    stats.spikes += removed;
    out = out.filter((_, i) => !bad[i]);
  }
  return chainFilter(out, stats);
}

function localOutliers(fx: Fix[]): Uint8Array {
  const n = fx.length;
  const bad = new Uint8Array(n);
  const W = P.LOCAL_WIN_S * 1000;
  const vxs: number[] = [];
  const vys: number[] = [];
  const xs: number[] = [];
  const ys: number[] = [];
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < n; i++) {
    const t = fx[i].t;
    while (fx[lo].t < t - W) lo++;
    while (hi + 1 < n && fx[hi + 1].t <= t + W) hi++;
    if (hi - lo < P.LOCAL_MIN_NEIGHBOURS) continue;
    vxs.length = 0;
    vys.length = 0;
    let prev = -1;
    for (let j = lo; j <= hi; j++) {
      if (j === i) continue;
      if (prev >= 0) {
        const dt = (fx[j].t - fx[prev].t) / 1000;
        if (dt > 0) {
          vxs.push((fx[j].x - fx[prev].x) / dt);
          vys.push((fx[j].y - fx[prev].y) / dt);
        }
      }
      prev = j;
    }
    if (vxs.length < 3) continue;
    const vx = median(vxs);
    const vy = median(vys);
    xs.length = 0;
    ys.length = 0;
    for (let j = lo; j <= hi; j++) {
      if (j === i) continue;
      const dt = (t - fx[j].t) / 1000;
      xs.push(fx[j].x + vx * dt);
      ys.push(fx[j].y + vy * dt);
    }
    const dev = Math.hypot(fx[i].x - median(xs), fx[i].y - median(ys));
    if (dev > Math.max(P.DETOUR_MIN, 3 * fx[i].accEff)) bad[i] = 1;
  }
  return bad;
}

function chainFilter(fixes: Fix[], stats: CleanStats): Fix[] {
  if (fixes.length < 3) return fixes;
  type Chain = { fx: Fix[] };
  let chains: Chain[] = [];
  let cur: Chain = { fx: [fixes[0]] };
  for (let i = 1; i < fixes.length; i++) {
    const f = fixes[i];
    if (consistent(cur.fx[cur.fx.length - 1], f)) cur.fx.push(f);
    else {
      chains.push(cur);
      cur = { fx: [f] };
    }
  }
  chains.push(cur);
  const isShort = (c: Chain) => c.fx.length <= P.SPIKE_MAX_FIXES && c.fx[c.fx.length - 1].t - c.fx[0].t <= P.SPIKE_MAX_S * 1000;
  const first = (c: Chain) => c.fx[0];
  const last = (c: Chain) => c.fx[c.fx.length - 1];

  for (let pass = 0; pass < 8 && chains.length > 1; pass++) {
    let changed = false;
    const next: Chain[] = [];
    for (let i = 0; i < chains.length; ) {
      // A run of short chains, judged together against the chains around it.
      let j = i;
      while (j < chains.length && isShort(chains[j])) j++;
      if (j > i) {
        const prev = next.length ? next[next.length - 1] : null;
        const after = j < chains.length ? chains[j] : null;
        const count = chains.slice(i, j).reduce((s, c) => s + c.fx.length, 0);
        const longer = (o: Chain | null) => !!o && o.fx.length >= 2 * count && o.fx.length >= 3;
        if ((prev && after && consistent(last(prev), first(after))) || (!prev && longer(after)) || (!after && longer(prev))) {
          stats.spikes += count;
          changed = true;
          i = j;
          continue;
        }
      }
      const c = chains[i];
      const prev = next.length ? next[next.length - 1] : null;
      if (prev && consistent(last(prev), first(c))) {
        prev.fx.push(...c.fx);
        changed = true;
      } else next.push(c);
      i++;
    }
    chains = next;
    if (!changed) break;
  }
  return chains.flatMap((c) => c.fx);
}

/** Time stretches a source covers: fixes no further apart than its gap limit. */
export function coverage(fixes: Fix[], gapS: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  if (!fixes.length) return out;
  let a = fixes[0].t;
  let b = a;
  for (let i = 1; i < fixes.length; i++) {
    const t = fixes[i].t;
    if (t - b > gapS * 1000) {
      out.push([a, b]);
      a = t;
    }
    b = t;
  }
  out.push([a, b]);
  return out;
}

export function inIntervals(t: number, iv: Array<[number, number]>): boolean {
  // Binary search: intervals are sorted and disjoint.
  let lo = 0;
  let hi = iv.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (t < iv[mid][0]) hi = mid - 1;
    else if (t > iv[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Garmin over phone over OwnTracks: a lower source fills only where higher ones are silent. */
export function mergeSources(src: Fix[][], stats: CleanStats): Fix[] {
  const covered: Array<Array<[number, number]>> = [];
  const out: Fix[] = [];
  for (let r = 0; r < 3; r++) {
    const fixes = src[r];
    for (const f of fixes) {
      if (covered.some((iv) => inIntervals(f.t, iv))) stats.covered++;
      else out.push(f);
    }
    covered.push(coverage(fixes, P.COVER_GAP[SRC_BY_RANK[r]]));
  }
  out.sort((a, b) => a.t - b.t || a.rank - b.rank);
  // Two sources at the very same millisecond: keep the preferred one.
  const dedup: Fix[] = [];
  for (const f of out) {
    if (dedup.length && dedup[dedup.length - 1].t === f.t) continue;
    dedup.push(f);
  }
  return dedup;
}
