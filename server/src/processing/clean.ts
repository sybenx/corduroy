// Input cleaning: validate fixes, drop duplicates and spikes per source, and
// merge sources with Garmin over phone over OwnTracks.
import { makeProjection, median, projX, projY, type Projection } from './geo.js';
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
  // A day's fixes sit within hours of each other. One from a phone clock
  // reset to 1970 would stretch the day to decades of empty time.
  if (ok.length > 1) {
    const tMid = median(ok.map((p) => p.t));
    const near = ok.filter((p) => Math.abs(p.t - tMid) <= P.DAY_SPAN_MAX_S * 1000);
    ok.length = 0;
    ok.push(...near);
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
  return sparseOutAndBack(chainFilter(out, stats), stats);
}

/**
 * Sparse data (battery saver, live pings, OwnTracks): the chain test allows
 * 50 m/s, so 1.5 km between fixes 30 s apart. A spike moves the position but
 * not the reported (Doppler) speed, so with reported speeds a fix is a spike
 * when (1) getting to it and away again would take far more speed than any
 * the phone reported, or (2) the rider was going straight (the distance
 * between its neighbours matches their reported speeds, as on a lift) and
 * it sits well off that line. With no reported speeds only the plainest
 * case is judged: out 150+ m and straight back (also used for a fix with no
 * speed of its own, a Wi-Fi or cell position, among fixes with one). A
 * spike can hold for two or three fixes; those go when jumping there and
 * back both outrun the reported speeds.
 */
function sparseOutAndBack(fx: Fix[], stats: CleanStats): Fix[] {
  for (let pass = 0; pass < 3 && fx.length >= 3; pass++) {
    // Every reading of the track gets a strength: a lone spike, or one held
    // for two or three fixes. The strongest go first, and each needs its
    // two neighbours left in place: a good fix beside a spike is judged
    // against a line through that spike and can look off it too, but less.
    const cands: Array<[number, number, number]> = [];
    for (let i = 1; i + 1 < fx.length; i++) {
      const s = sparseSpikeScore(fx, i);
      if (s >= 1) cands.push([i, 1, s]);
      for (let m = 2; m <= P.SPARSE_PLATEAU_MAX && i + m < fx.length; m++) {
        const sm = sparsePlateau(fx, i, m);
        if (sm >= 1) cands.push([i, m, sm]);
      }
    }
    if (!cands.length) break;
    cands.sort((x, y) => y[2] - x[2]);
    const bad = new Uint8Array(fx.length);
    const anchor = new Uint8Array(fx.length);
    let removed = 0;
    for (const [i, m] of cands) {
      let free = !bad[i - 1] && !bad[i + m];
      for (let j = i; j < i + m && free; j++) free = !bad[j] && !anchor[j];
      if (!free) continue;
      for (let j = i; j < i + m; j++) bad[j] = 1;
      anchor[i - 1] = 1;
      anchor[i + m] = 1;
      removed += m;
    }
    stats.spikes += removed;
    fx = fx.filter((_, i) => !bad[i]);
  }
  return fx;
}

/**
 * The rider went straight from a to c, judged without b: the way into a and
 * the way out of c both line up with the line from a to c (as on a lift).
 * A corner (unloading, then skiing off) does not.
 */
function straightAround(fx: Fix[], i: number): boolean {
  return i >= 2 && i + 2 < fx.length && straightThrough(fx[i - 2], fx[i - 1], fx[i + 1], fx[i + 2]);
}

/** The way from p into a and from c on to n lines up with the line from a to c. */
function straightThrough(p: Fix | undefined, a: Fix, c: Fix, n: Fix | undefined): boolean {
  if (!p || !n) return false;
  const leg = (u: Fix, v: Fix) => [v.x - u.x, v.y - u.y, Math.hypot(v.x - u.x, v.y - u.y), 2 * (u.accEff + v.accEff)] as const;
  const [cx, cy, cl, ce] = leg(a, c);
  const [px, py, pl, pe] = leg(p, a);
  const [nx, ny, nl, ne] = leg(c, n);
  if (cl < ce || pl < pe || nl < ne) return false;
  const cos = Math.cos((P.SPARSE_STRAIGHT_DEG * Math.PI) / 180);
  return (px * cx + py * cy) / (pl * cl) >= cos && (nx * cx + ny * cy) / (nl * cl) >= cos;
}

/** How strongly fix i looks like a spike between its neighbours: 1 or more is a spike. 0 when the data is dense or too far apart. */
function sparseSpikeScore(fx: Fix[], i: number): number {
  const a = fx[i - 1];
  const b = fx[i];
  const c = fx[i + 1];
  if (c.t - a.t > P.SPARSE_MAX_SPAN_S * 1000) return 0;
  // Dense data is the local fit's to judge.
  if (b.t - a.t <= P.LOCAL_WIN_S * 1000 && c.t - b.t <= P.LOCAL_WIN_S * 1000) return 0;
  const dt1 = (b.t - a.t) / 1000;
  const dt2 = (c.t - b.t) / 1000;
  const dab = Math.hypot(b.x - a.x, b.y - a.y);
  const dbc = Math.hypot(c.x - b.x, c.y - b.y);
  const dac = Math.hypot(c.x - a.x, c.y - a.y);
  const spds = [a.spd, b.spd, c.spd].filter((v) => Number.isFinite(v));
  if (spds.length >= 2) {
    let s = 0;
    const vAllow = P.SPARSE_SPEED_K * Math.max(...spds) + P.SPARSE_SPEED_SLACK;
    if (Math.min(dab, dbc) >= P.SPARSE_OFF_LINE) {
      const v1 = (dab - 2 * (a.accEff + b.accEff)) / dt1;
      const v2 = (dbc - 2 * (b.accEff + c.accEff)) / dt2;
      s = Math.min(v1, v2) / vAllow;
    }
    const vMean = spds.reduce((s, v) => s + v, 0) / spds.length;
    // Riding a cable: one steady speed, straight. A skier's speed varies and a piste bends.
    const steady = Math.min(...spds) >= P.SPARSE_STEADY_MIN && Math.max(...spds) <= P.SPARSE_STEADY_RATIO * Math.min(...spds);
    if (steady && dac / (dt1 + dt2) >= P.SPARSE_STRAIGHT * vMean && straightAround(fx, i)) {
      const u = dt1 / (dt1 + dt2);
      const dev = Math.hypot(b.x - (a.x + u * (c.x - a.x)), b.y - (a.y + u * (c.y - a.y)));
      // A piste bows between fixes far apart; a lift does not.
      s = Math.max(s, dev / Math.max(P.SPARSE_OFF_LINE, P.SPARSE_OFF_SHARE * dac, P.SPARSE_ACC_K * b.accEff + Math.max(a.accEff, c.accEff)));
    }
    // No speed of its own (a Wi-Fi or cell position): out and straight back
    // faster than the rider was going either side.
    if (!Number.isFinite(b.spd)) {
      const vTrip = (dab + dbc - 2 * (a.accEff + 2 * b.accEff + c.accEff)) / (dt1 + dt2);
      if (vTrip > Math.max(...spds)) s = Math.max(s, outAndBack(a, b, c, dab, dbc, dac));
    }
    return s;
  }
  // No speeds at all: only while the rider stood still either side. Riding up
  // to the top and skiing straight back down looks the same when moving.
  const still = (u: Fix | undefined, v: Fix) => !u || Math.hypot(v.x - u.x, v.y - u.y) <= P.SPARSE_STILL_M + u.accEff + v.accEff;
  if (!still(fx[i - 2], a) || !still(fx[i + 2], c)) return 0;
  return outAndBack(a, b, c, dab, dbc, dac);
}

/** Out at least SPARSE_MIN_JUMP and straight back: 1 or more is a spike. */
function outAndBack(a: Fix, b: Fix, c: Fix, dab: number, dbc: number, dac: number): number {
  const jump = Math.max(P.SPARSE_MIN_JUMP, P.SPARSE_ACC_K * b.accEff + Math.max(a.accEff, c.accEff));
  if (dab + dbc < P.SPARSE_RATIO * Math.max(dac, P.SPARSE_MIN_JUMP / 3)) return 0;
  return Math.min(dab, dbc) / jump;
}

/**
 * How strongly fixes i to i+m-1 look like one spike that held (1 or more
 * is a spike). Every one of them sits well off the way straight from the
 * fix before to the fix after, which the reported speeds allow, and
 * (1) jumping there and back both need more than the allowed speed, or
 * (2) one jump needs far more than the cable-steady speeds at its two ends
 * (a chair does not speed up and slow down between fixes; a skier might,
 * so this needs a steady pair), or (3) it is out and straight back, faster
 * than the rider was going, or (4) the rider was on a cable: one steady
 * speed, straight on through.
 */
function sparsePlateau(fx: Fix[], i: number, m: number): number {
  const a = fx[i - 1];
  const b0 = fx[i];
  const b1 = fx[i + m - 1];
  const c = fx[i + m];
  if (c.t - a.t > ((m + 1) * P.SPARSE_MAX_SPAN_S * 1000) / 2) return 0;
  if (b0.t - a.t <= P.LOCAL_WIN_S * 1000 && c.t - b1.t <= P.LOCAL_WIN_S * 1000) return 0;
  let vMax = -Infinity;
  let n = 0;
  for (let j = i - 1; j <= i + m; j++) {
    if (!Number.isFinite(fx[j].spd)) continue;
    vMax = Math.max(vMax, fx[j].spd);
    n++;
  }
  if (n < 2) return 0;
  const dIn = Math.hypot(b0.x - a.x, b0.y - a.y);
  const dOut = Math.hypot(c.x - b1.x, c.y - b1.y);
  const dac = Math.hypot(c.x - a.x, c.y - a.y);
  if (Math.min(dIn, dOut) < P.SPARSE_OFF_LINE) return 0;
  const span = (c.t - a.t) / 1000;
  let off = Infinity;
  for (let j = i; j < i + m; j++) {
    const f = fx[j];
    const u = (f.t - a.t) / 1000 / span;
    const dev = Math.hypot(f.x - (a.x + u * (c.x - a.x)), f.y - (a.y + u * (c.y - a.y)));
    off = Math.min(off, dev / Math.max(P.SPARSE_OFF_LINE, P.SPARSE_OFF_SHARE * dac, P.SPARSE_ACC_K * f.accEff + Math.max(a.accEff, c.accEff)));
  }
  if (off < 1) return 0;
  const dtIn = (b0.t - a.t) / 1000;
  const dtOut = (c.t - b1.t) / 1000;
  const vIn = (dIn - 2 * (a.accEff + b0.accEff)) / dtIn;
  const vOut = (dOut - 2 * (b1.accEff + c.accEff)) / dtOut;
  const vBy = (dac - 2 * (a.accEff + c.accEff)) / span;
  const vAllow = P.SPARSE_SPEED_K * vMax + P.SPARSE_SPEED_SLACK;
  let s = vBy < vAllow ? Math.min(vIn, vOut) / vAllow : 0;
  const vSteady = P.SPARSE_STEADY_K * vMax + P.SPARSE_STEADY_SLACK;
  const steady = (u: Fix, v: Fix) => Number.isFinite(u.spd) && Number.isFinite(v.spd) && Math.min(u.spd, v.spd) >= P.SPARSE_STEADY_MIN && Math.max(u.spd, v.spd) <= P.SPARSE_STEADY_RATIO * Math.min(u.spd, v.spd);
  // The other reading of one bad jump: the fix at its far end is a lone
  // spike. The held spike is taken only when it leaves the smoother track.
  const vSkip = (u: Fix | undefined, v: Fix) => (u ? (Math.hypot(v.x - u.x, v.y - u.y) - 2 * (u.accEff + v.accEff)) / (Math.abs(v.t - u.t) / 1000) : Infinity);
  // ...and the way straight past it is as fast as the reported speeds (a
  // chair goes straight on; a rider turning back at the top does not).
  let vSum = 0;
  for (let j = i - 1; j <= i + m; j++) if (Number.isFinite(fx[j].spd)) vSum += fx[j].spd;
  // A held spike jumps away and back. When the side without the bad jump
  // runs on smoothly from steady motion, the spike is on the far side of it.
  const smooth = (p: Fix | undefined, q: Fix, r: Fix) => {
    if (!p || !steady(p, q)) return false;
    const k = (r.t - q.t) / (q.t - p.t);
    const dev = Math.hypot(r.x - (q.x + (q.x - p.x) * k), r.y - (q.y + (q.y - p.y) * k));
    return dev < Math.max(P.SPARSE_OFF_LINE, P.SPARSE_ACC_K * r.accEff + q.accEff);
  };
  if (vBy < vSteady && dac / span >= (P.SPARSE_STRAIGHT * vSum) / n) {
    if (steady(b1, c) && vOut >= vSteady && vBy < vSkip(fx[i + m + 1], b1) && !smooth(fx[i - 2], a, b0)) s = Math.max(s, vOut / vSteady);
    if (steady(a, b0) && vIn >= vSteady && vBy < vSkip(fx[i - 2], b0) && !smooth(fx[i + m + 1], c, b1)) s = Math.max(s, vIn / vSteady);
  }
  // (4) On a cable: one steady speed throughout, and the way past it as
  // fast and in line with the way in and out.
  let vMin = Infinity;
  for (let j = i - 1; j <= i + m; j++) if (Number.isFinite(fx[j].spd)) vMin = Math.min(vMin, fx[j].spd);
  const cable = n === m + 2 && vMin >= P.SPARSE_STEADY_MIN && vMax <= P.SPARSE_STEADY_RATIO * vMin;
  if (cable && dac / span >= (P.SPARSE_STRAIGHT * vSum) / n && straightThrough(fx[i - 2], a, c, fx[i + m + 1])) s = Math.max(s, off);
  const jump = Math.max(P.SPARSE_MIN_JUMP, P.SPARSE_ACC_K * Math.max(b0.accEff, b1.accEff) + Math.max(a.accEff, c.accEff));
  // (3) Out and back at well over the reported speeds (riding up and skiing straight back down is at them).
  const vTrip = (dIn + dOut) / (dtIn + dtOut);
  if (vTrip > P.SPARSE_SPEED_K * vMax + P.SPARSE_TRIP_SLACK && dIn + dOut >= P.SPARSE_RATIO * Math.max(dac, P.SPARSE_MIN_JUMP / 3)) s = Math.max(s, Math.min(dIn, dOut) / jump);
  return s;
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
