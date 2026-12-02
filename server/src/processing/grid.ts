// The day on a fixed time grid (5 s cells). Dense 1 Hz fixes are averaged,
// sparse ones (live pings, battery saver, OwnTracks) are interpolated, and
// long silences become holes. Every later step reads the grid, so windows
// are in seconds whatever the sampling was.
import type { Fix } from './clean.js';
import { median } from './geo.js';
import { byQ, P, type AltQ } from './params.js';

export const OBS = 0;
export const INTERP = 1;
export const HOLE = 2;

export interface Grid {
  n: number;
  t0: number;
  step: number;
  stepS: number;
  /** Cell center time, ms. */
  tc: Float64Array;
  x: Float64Array;
  y: Float64Array;
  /** Smoothed best altitude, NaN where unknown. */
  z: Float64Array;
  zq: Uint8Array;
  /** Best accuracy among the cell's fixes. */
  acc: Float64Array;
  /** Median accuracy of the cell's fixes: how far GPS wander alone can carry it. */
  accMed: Float64Array;
  /** Median reported (Doppler) speed of the cell's fixes, NaN without any. */
  dop: Float64Array;
  kind: Uint8Array;
  /** Merged fix index range [f0, f1) of an observed cell; -1 otherwise. */
  f0: Int32Array;
  f1: Int32Array;
  /** Velocity over a ~20 s baseline. */
  vx: Float64Array;
  vy: Float64Array;
  vh: Float64Array;
  /** Speed over a ~10 s baseline. */
  v10: Float64Array;
  /** Vertical speed, NaN where unknown. */
  vz: Float64Array;
  moving: Uint8Array;
  /** Any altitude at all today. */
  hasAlt: boolean;
}

export function buildGrid(fixes: Fix[]): Grid {
  const step = P.GRID_S * 1000;
  const t0 = fixes[0].t;
  const n = Math.floor((fixes[fixes.length - 1].t - t0) / step) + 1;
  const g: Grid = {
    n,
    t0,
    step,
    stepS: P.GRID_S,
    tc: new Float64Array(n),
    x: new Float64Array(n),
    y: new Float64Array(n),
    z: new Float64Array(n).fill(NaN),
    zq: new Uint8Array(n),
    acc: new Float64Array(n),
    accMed: new Float64Array(n),
    dop: new Float64Array(n).fill(NaN),
    kind: new Uint8Array(n).fill(HOLE),
    f0: new Int32Array(n).fill(-1),
    f1: new Int32Array(n).fill(-1),
    vx: new Float64Array(n),
    vy: new Float64Array(n),
    vh: new Float64Array(n),
    v10: new Float64Array(n),
    vz: new Float64Array(n).fill(NaN),
    moving: new Uint8Array(n),
    hasAlt: false,
  };
  for (let k = 0; k < n; k++) g.tc[k] = t0 + k * step + step / 2;

  // Observed cells: accuracy-weighted mean position, median altitude of the best quality present.
  const zRaw = new Float64Array(n).fill(NaN);
  let i = 0;
  const alts: number[] = [];
  const accs: number[] = [];
  const spds: number[] = [];
  for (let k = 0; k < n; k++) {
    const end = t0 + (k + 1) * step;
    const start = i;
    while (i < fixes.length && fixes[i].t < end) i++;
    if (i === start) continue;
    let sw = 0;
    let sx = 0;
    let sy = 0;
    let bestAcc = Infinity;
    let q: AltQ = 0;
    accs.length = 0;
    spds.length = 0;
    for (let j = start; j < i; j++) {
      const f = fixes[j];
      const w = 1 / (f.accEff * f.accEff);
      sw += w;
      sx += w * f.x;
      sy += w * f.y;
      if (f.accEff < bestAcc) bestAcc = f.accEff;
      if (f.altQ > q) q = f.altQ;
      accs.push(f.accEff);
      if (Number.isFinite(f.spd)) spds.push(f.spd);
    }
    alts.length = 0;
    if (q) for (let j = start; j < i; j++) if (fixes[j].altQ === q) alts.push(fixes[j].alt);
    g.kind[k] = OBS;
    g.f0[k] = start;
    g.f1[k] = i;
    g.x[k] = sx / sw;
    g.y[k] = sy / sw;
    g.acc[k] = bestAcc;
    g.accMed[k] = median(accs);
    if (spds.length) g.dop[k] = median(spds);
    g.zq[k] = q;
    if (q) zRaw[k] = median(alts);
  }

  smoothObservedAltitude(g, zRaw);

  // Fill unobserved cells between observed ones: interpolate short silences, mark long ones as holes.
  let prev = -1;
  for (let k = 0; k < n; k++) {
    if (g.kind[k] !== OBS) continue;
    if (prev >= 0 && k - prev > 1) {
      const fa = fixes[g.f1[prev] - 1];
      const fb = fixes[g.f0[k]];
      const span = fb.t - fa.t;
      const kind = span <= P.MAX_INTERP_S * 1000 ? INTERP : HOLE;
      for (let m = prev + 1; m < k; m++) {
        const u = Math.min(1, Math.max(0, (g.tc[m] - fa.t) / Math.max(1, span)));
        g.kind[m] = kind;
        g.x[m] = fa.x + u * (fb.x - fa.x);
        g.y[m] = fa.y + u * (fb.y - fa.y);
        g.acc[m] = Math.max(g.acc[prev], g.acc[k]);
        g.accMed[m] = Math.max(g.accMed[prev], g.accMed[k]);
        if (kind === INTERP && !Number.isNaN(g.z[prev]) && !Number.isNaN(g.z[k])) {
          const uz = (g.tc[m] - g.tc[prev]) / (g.tc[k] - g.tc[prev]);
          g.z[m] = g.z[prev] + uz * (g.z[k] - g.z[prev]);
          g.zq[m] = Math.min(g.zq[prev], g.zq[k]) as AltQ;
        }
      }
    }
    prev = k;
  }
  for (let k = 0; k < n; k++) if (!Number.isNaN(g.z[k])) g.hasAlt = true;

  kinematics(g);
  return g;
}

/**
 * Hampel filter then a moving average on observed cells, per altitude
 * quality. Windows stretch over sparse data so a lone live ping still has
 * neighbours to be judged against.
 */
function smoothObservedAltitude(g: Grid, zRaw: Float64Array): void {
  const idx: number[] = [];
  for (let k = 0; k < g.n; k++) if (!Number.isNaN(zRaw[k])) idx.push(k);
  if (!idx.length) return;
  const m = idx.length;
  const clean = new Float64Array(m);
  const win: number[] = [];
  const dev: number[] = [];
  const window = (j: number, halfS: number, minSide: number): [number, number] => {
    const half = halfS * 1000;
    const t = g.tc[idx[j]];
    let a = j;
    let b = j;
    while (a > 0 && (t - g.tc[idx[a - 1]] <= half || j - a < minSide) && t - g.tc[idx[a - 1]] <= 3 * half) a--;
    while (b + 1 < m && (g.tc[idx[b + 1]] - t <= half || b - j < minSide) && g.tc[idx[b + 1]] - t <= 3 * half) b++;
    return [a, b];
  };
  // Both passes fit a straight line through the window rather than taking a
  // plain average or median: a rider on a lift or a run changes altitude
  // steadily, and a flat estimate is biased wherever the window is one-sided
  // (next to a hole, a change of source, the ends of the day).
  /** Least-squares line through same-quality cells [a, b] (skipping one): [value at t, slope per s]. */
  const fit = (a: number, b: number, q: number, vals: (i: number) => number, skip: number, t: number): [number, number] => {
    let st = 0;
    let sz = 0;
    let stt = 0;
    let stz = 0;
    let c = 0;
    for (let i = a; i <= b; i++) {
      if (i === skip || g.zq[idx[i]] !== q) continue;
      const ti = (g.tc[idx[i]] - t) / 1000;
      const zi = vals(i);
      st += ti;
      sz += zi;
      stt += ti * ti;
      stz += ti * zi;
      c++;
    }
    if (!c) return [NaN, 0];
    const den = c * stt - st * st;
    if (c < 3 || Math.abs(den) < 1e-9) return [sz / c, 0];
    const slope = (c * stz - st * sz) / den;
    return [(sz - slope * st) / c, slope];
  };
  const raw = (i: number) => zRaw[idx[i]];
  for (let j = 0; j < m; j++) {
    const k = idx[j];
    const q = g.zq[k] as AltQ;
    const [a, b] = window(j, P.ALT_HAMPEL_HALF, 2);
    const t = g.tc[k];
    // This cell against the line through its neighbours, compared with how
    // far the neighbours themselves sit from the line through all of them.
    const [line] = fit(a, b, q, raw, j, t);
    if (!Number.isFinite(line)) {
      clean[j] = zRaw[k];
      continue;
    }
    let same = 0;
    for (let i = a; i <= b; i++) if (i !== j && g.zq[idx[i]] === q) same++;
    if (same < P.ALT_HAMPEL_DENSE) {
      // Sparse (live pings): a line through a few points 45 s apart cuts real
      // summits short, so compare with the plain median, which scales itself.
      win.length = 0;
      for (let i = a; i <= b; i++) if (g.zq[idx[i]] === q) win.push(raw(i));
      const med = median(win);
      dev.length = 0;
      for (const v of win) dev.push(Math.abs(v - med));
      const mad = 1.4826 * median(dev);
      const thr = P.ALT_HAMPEL_K * Math.max(mad, byQ(P.ALT_HAMPEL_FLOOR, q));
      clean[j] = win.length >= 3 && Math.abs(zRaw[k] - med) > thr ? med : zRaw[k];
      continue;
    }
    const [at, slope] = fit(a, b, q, raw, -1, t);
    win.length = 0;
    for (let i = a; i <= b; i++) {
      if (i === j || g.zq[idx[i]] !== q) continue;
      win.push(raw(i) - (at + (slope * (g.tc[idx[i]] - t)) / 1000));
    }
    const med = median(win);
    dev.length = 0;
    for (const v of win) dev.push(Math.abs(v - med));
    const mad = 1.4826 * median(dev);
    const thr = P.ALT_HAMPEL_K * Math.max(Number.isFinite(mad) ? mad : 0, byQ(P.ALT_HAMPEL_FLOOR, q));
    clean[j] = Math.abs(zRaw[k] - line) > thr ? line : zRaw[k];
  }
  for (let j = 0; j < m; j++) {
    const k = idx[j];
    const q = g.zq[k] as AltQ;
    const [a, b] = window(j, byQ(P.ALT_SMOOTH_HALF, q), q === 2 ? 0 : 1);
    const [v] = fit(a, b, q, (i) => clean[i], -1, g.tc[k]);
    g.z[k] = Number.isFinite(v) ? v : clean[j];
  }
}

function kinematics(g: Grid): void {
  const n = g.n;
  const vel = (k: number, h: number): [number, number] => {
    let a = Math.max(0, k - h);
    let b = Math.min(n - 1, k + h);
    while (a < k && g.kind[a] === HOLE) a++;
    while (b > k && g.kind[b] === HOLE) b--;
    if (b <= a) return [0, 0];
    const dt = (g.tc[b] - g.tc[a]) / 1000;
    return [(g.x[b] - g.x[a]) / dt, (g.y[b] - g.y[a]) / dt];
  };
  for (let k = 0; k < n; k++) {
    if (g.kind[k] === HOLE) continue;
    const [vx, vy] = vel(k, P.SPEED_HALF_CELLS);
    g.vx[k] = vx;
    g.vy[k] = vy;
    g.vh[k] = Math.hypot(vx, vy);
    const [ax, ay] = vel(k, 1);
    g.v10[k] = Math.hypot(ax, ay);
    g.moving[k] = g.vh[k] >= Math.max(P.V_MOVE, g.acc[k] / P.V_MOVE_ACC_DIV) ? 1 : 0;
  }
  // Vertical speed: least squares slope over a window of known altitudes.
  for (let k = 0; k < n; k++) {
    if (Number.isNaN(g.z[k])) continue;
    const half = Math.round(byQ(P.VZ_HALF, g.zq[k] as AltQ) / g.stepS);
    let st = 0;
    let sz = 0;
    let stt = 0;
    let stz = 0;
    let c = 0;
    for (let j = Math.max(0, k - half); j <= Math.min(n - 1, k + half); j++) {
      if (Number.isNaN(g.z[j]) || g.kind[j] === HOLE) continue;
      const t = (g.tc[j] - g.tc[k]) / 1000;
      st += t;
      sz += g.z[j];
      stt += t * t;
      stz += t * g.z[j];
      c++;
    }
    const den = c * stt - st * st;
    if (c >= 3 && den > 0) g.vz[k] = (c * stz - st * sz) / den;
  }
}

/** Altitude at a cell, or the nearest known one within `maxCells`. */
export function zNear(g: Grid, k: number, maxCells = 24): number {
  if (!Number.isNaN(g.z[k])) return g.z[k];
  for (let d = 1; d <= maxCells; d++) {
    if (k - d >= 0 && !Number.isNaN(g.z[k - d])) return g.z[k - d];
    if (k + d < g.n && !Number.isNaN(g.z[k + d])) return g.z[k + d];
  }
  return NaN;
}

/** Worst altitude quality among known cells in [a, b]; 0 when none known. */
export function zQuality(g: Grid, a: number, b: number): AltQ {
  let q = 3;
  for (let k = a; k <= b; k++) if (!Number.isNaN(g.z[k]) && g.zq[k] < q) q = g.zq[k];
  return (q === 3 ? 0 : q) as AltQ;
}

export interface Leg {
  a: number;
  b: number;
  dz: number;
}

/**
 * Splits [from, to] into alternating up and down legs at altitude turning
 * points. A reversal counts only once it exceeds the threshold for the
 * altitude quality, so noise and small bumps stay inside a leg.
 */
export function zigzag(g: Grid, from: number, to: number, thr: Record<string, number> = P.ZZ_THR): Leg[] {
  let first = -1;
  let last = -1;
  for (let k = from; k <= to; k++) {
    if (Number.isNaN(g.z[k])) continue;
    if (first < 0) first = k;
    last = k;
  }
  if (first < 0 || last === first) return [];
  const turns: number[] = [first];
  let dir = 0;
  let ext = first;
  let hiK = first;
  let loK = first;
  for (let k = first + 1; k <= last; k++) {
    const z = g.z[k];
    if (Number.isNaN(z)) continue;
    const h = byQ(thr, g.zq[k] as AltQ);
    if (dir === 0) {
      if (z > g.z[hiK]) hiK = k;
      if (z < g.z[loK]) loK = k;
      if (z - g.z[loK] >= h) {
        if (loK !== first) turns.push(loK);
        dir = 1;
        ext = k;
      } else if (g.z[hiK] - z >= h) {
        if (hiK !== first) turns.push(hiK);
        dir = -1;
        ext = k;
      }
    } else if (dir === 1) {
      if (z >= g.z[ext]) ext = k;
      else if (g.z[ext] - z >= h) {
        turns.push(ext);
        dir = -1;
        ext = k;
      }
    } else {
      if (z <= g.z[ext]) ext = k;
      else if (z - g.z[ext] >= h) {
        turns.push(ext);
        dir = 1;
        ext = k;
      }
    }
  }
  if (dir !== 0 && ext !== turns[turns.length - 1]) turns.push(ext);
  if (last !== turns[turns.length - 1]) turns.push(last);
  const legs: Leg[] = [];
  for (let i = 0; i + 1 < turns.length; i++) {
    const a = turns[i];
    const b = turns[i + 1];
    legs.push({ a, b, dz: g.z[b] - g.z[a] });
  }
  return legs;
}

/** Total climb (sign 1) or drop (sign -1) over [a, b], ignoring wiggles under the hysteresis. */
export function hysteresisSum(g: Grid, a: number, b: number, sign: 1 | -1, hyst: Record<string, number> = P.VERT_HYST): number {
  let total = 0;
  for (const leg of zigzag(g, a, b, hyst)) if (sign * leg.dz > 0) total += sign * leg.dz;
  return total;
}

