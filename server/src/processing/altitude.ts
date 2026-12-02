// Altitude: barometric pressure is precise over minutes but drifts with the
// weather over hours; GPS altitude is unbiased over hours but noisy by tens
// of meters. Calibrated barometer = baro altitude + median(GPS - baro) over
// a long sliding window. Garmin altitude is already barometric.
import type { Fix } from './clean.js';
import { median } from './geo.js';
import { P } from './params.js';

/** Standard-atmosphere altitude for a pressure in hPa. */
export function baroAltitude(hPa: number): number {
  return 44330.77 * (1 - Math.pow(hPa / 1013.25, 0.190263));
}

interface Knot {
  t: number;
  off: number;
}

/** Calibration offsets (GPS minus baro) at regular times, from fixes that carry both. */
function calibrationKnots(fixes: Fix[]): Knot[] {
  const ts: number[] = [];
  const ds: number[] = [];
  for (const f of fixes) {
    if (Number.isNaN(f.p) || Number.isNaN(f.gpsAlt)) continue;
    if (f.accEff > 30) continue; // vertical error grows with horizontal error
    ts.push(f.t);
    ds.push(f.gpsAlt - baroAltitude(f.p));
  }
  if (!ts.length) return [];
  const half = (P.BARO_CAL_WIN / 2) * 1000;
  const step = P.BARO_CAL_STEP * 1000;
  const knots: Knot[] = [];
  let lo = 0;
  let hi = 0;
  for (let tau = ts[0]; tau <= ts[ts.length - 1] + step / 2; tau += step) {
    while (lo < ts.length && ts[lo] < tau - half) lo++;
    while (hi < ts.length && ts[hi] <= tau + half) hi++;
    if (hi - lo >= P.BARO_CAL_MIN) knots.push({ t: tau, off: median(ds.slice(lo, hi)) });
  }
  if (!knots.length && ds.length >= 3) knots.push({ t: ts[0], off: median(ds) });
  return knots;
}

function offsetAt(knots: Knot[], t: number): number {
  if (!knots.length) return 0;
  if (t <= knots[0].t) return knots[0].off;
  const last = knots[knots.length - 1];
  if (t >= last.t) return last.off;
  let lo = 0;
  let hi = knots.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (knots[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = knots[lo];
  const b = knots[hi];
  return a.off + ((t - a.t) / (b.t - a.t)) * (b.off - a.off);
}

/** Sets `alt` and `altQ` on one source's fixes. */
export function fuseSourceAltitude(fixes: Fix[]): void {
  if (!fixes.length) return;
  const garmin = fixes[0].src === 'garmin';
  const knots = fixes.some((f) => !Number.isNaN(f.p)) ? calibrationKnots(fixes) : [];
  for (const f of fixes) {
    if (!Number.isNaN(f.p)) {
      f.alt = baroAltitude(f.p) + offsetAt(knots, f.t);
      f.altQ = 2;
    } else if (!Number.isNaN(f.gpsAlt)) {
      f.alt = f.gpsAlt;
      f.altQ = garmin ? 2 : 1;
    }
  }
}

/** Altitude of a time-sorted series at t, if fixes sit within maxGap on both sides. */
function altAt(ref: Fix[], t: number, maxGapMs: number): number {
  let lo = 0;
  let hi = ref.length - 1;
  if (hi < 0 || t < ref[0].t - maxGapMs || t > ref[hi].t + maxGapMs) return NaN;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ref[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = ref[lo];
  const b = ref[hi];
  if (a.t === t) return a.alt;
  if (b.t === t) return b.alt;
  if (t < a.t || t > b.t) return Math.abs(t - a.t) <= maxGapMs ? a.alt : Math.abs(t - b.t) <= maxGapMs ? b.alt : NaN;
  if (b.t - a.t > 2 * maxGapMs) return NaN;
  return a.alt + ((t - a.t) / (b.t - a.t)) * (b.alt - a.alt);
}

/**
 * Shifts each lower-priority source's altitude onto the preferred one, using
 * the median difference where both recorded at once, so switching sources
 * mid-day adds no fake vertical. Returns the shift applied per rank.
 */
export function alignSources(src: Fix[][]): number[] {
  const shifts = [0, 0, 0];
  for (let r = 1; r < 3; r++) {
    const ref = src
      .slice(0, r)
      .flat()
      .filter((f) => !Number.isNaN(f.alt))
      .sort((a, b) => a.t - b.t);
    if (!ref.length) continue;
    const diffs: number[] = [];
    for (const f of src[r]) {
      if (Number.isNaN(f.alt)) continue;
      const a = altAt(ref, f.t, 10_000);
      if (!Number.isNaN(a)) diffs.push(a - f.alt);
    }
    if (diffs.length < P.ALIGN_MIN_SAMPLES) continue;
    const off = median(diffs);
    shifts[r] = off;
    for (const f of src[r]) if (!Number.isNaN(f.alt)) f.alt += off;
  }
  return shifts;
}
