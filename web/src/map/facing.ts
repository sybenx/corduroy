// Which way is downhill, read from the package's own elevation tiles:
// - runs turned to run downhill and lifts to run uphill, whatever way they
//   were drawn, so the Trail map's arrows point the right way;
// - the way the resort faces: from the base area (the lowest lift bottoms)
//   toward the high ground, so the default view looks up the mountain like
//   a printed trail map;
// - the slope under one spot, so the view from where you stand looks up it.
// A package with no elevation tiles gets none of this (north up, no arrows).
import { heightsAt } from './snow';

type FC = GeoJSON.FeatureCollection;
type Pt = [number, number];
type Line = Pt[];

/** The resort's default view: looking from `base` up the mountain, `bearing` degrees clockwise from north. */
export type Facing = { bearing: number; base: Pt };

// Display heuristics (how the map is drawn), not tracker tunables.
/** Zoom the run and lift ends are read at: about 15 m per pixel with 512 px tiles. */
const ORIENT_Z = 12;
/** Zoom the slope under a spot is read at. */
const SPOT_Z = 14;
/** Ends closer in height than this: no arrows (a flat traverse, or too short to tell). */
const MIN_DROP_M = 4;
/** Lifts that climb less than this (carpets, tows on the flat) don't count toward the base. */
const MIN_LIFT_RISE_M = 40;
/** Lift bottoms within this much of the lowest one make up the base area. */
const BASE_BAND_M = 90;
/** The resort must climb this much, over this far, for its facing to mean anything. */
const MIN_RISE_M = 150;
const MIN_REACH_M = 400;
/** Half the width of the cross the slope under a spot is measured over. */
const SPOT_HALF_M = 40;
/** Gentler than this underfoot (a flat base area, a cat track) and the spot has no fall line. */
const MIN_SLOPE_DEG = 4;

const M_PER_DEG = 111_320;

function parts(g: GeoJSON.Geometry | null | undefined): Line[] {
  if (!g) return [];
  if (g.type === 'LineString') return [g.coordinates as Line];
  if (g.type === 'MultiLineString') return g.coordinates as Line[];
  return [];
}

const isDownhill = (f: GeoJSON.Feature) => {
  const t = f.properties?.['piste:type'];
  return t == null || t === 'downhill';
};

function bearingOf(from: Pt, to: Pt): { deg: number; m: number } {
  const dx = (to[0] - from[0]) * M_PER_DEG * Math.cos((from[1] * Math.PI) / 180);
  const dy = (to[1] - from[1]) * M_PER_DEG;
  return { deg: ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360, m: Math.hypot(dx, dy) };
}

function centroid(pts: Pt[]): Pt {
  let x = 0, y = 0;
  for (const p of pts) { x += p[0]; y += p[1]; }
  return [x / pts.length, y / pts.length];
}

/**
 * Turn the runs to run downhill and the lifts to run up (in place: the
 * features keep their properties, get `oriented: true` when their ends
 * say which way they go), and work out which way the resort faces.
 * Rejects when the package has no elevation tiles.
 */
export async function orientTrails(runs: FC, lifts: FC): Promise<Facing | null> {
  const items: { f: GeoJSON.Feature; lines: Line[]; lift: boolean }[] = [];
  for (const f of runs.features) {
    const ls = parts(f.geometry).filter((l) => l.length > 1);
    if (ls.length && isDownhill(f)) items.push({ f, lines: ls, lift: false });
  }
  for (const f of lifts.features) {
    const ls = parts(f.geometry).filter((l) => l.length > 1);
    if (ls.length) items.push({ f, lines: ls, lift: true });
  }
  const pts: Pt[] = [];
  for (const it of items) for (const l of it.lines) pts.push(l[0], l[l.length - 1]);
  if (!pts.length) return null;
  const h = await heightsAt(pts, ORIENT_Z);

  const liftEnds: { bottom: Pt; top: Pt; hb: number; ht: number }[] = [];
  const highs: { p: Pt; h: number }[] = [];
  let k = 0;
  for (const it of items) {
    let known = true;
    const flip: boolean[] = [];
    for (const l of it.lines) {
      const a = h[k++], b = h[k++];
      const first = l[0], last = l[l.length - 1];
      if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) < MIN_DROP_M) { known = false; flip.push(false); continue; }
      // Lifts go up, runs go down.
      const up = b > a;
      flip.push(it.lift ? !up : up);
      const [lo, hi, hlo, hhi] = up ? [first, last, a, b] : [last, first, b, a];
      if (it.lift) liftEnds.push({ bottom: lo, top: hi, hb: hlo, ht: hhi });
      highs.push({ p: hi, h: hhi });
    }
    if (!known) continue;
    it.lines.forEach((l, i) => { if (flip[i]) l.reverse(); });
    it.f.properties = { ...(it.f.properties ?? {}), oriented: true };
  }
  return facingFrom(liftEnds, highs);
}

/** From the base area (the lowest lift bottoms) toward the high ground (the top quarter of run and lift tops). */
function facingFrom(lifts: { bottom: Pt; top: Pt; hb: number; ht: number }[], highs: { p: Pt; h: number }[]): Facing | null {
  const real = lifts.filter((l) => l.ht - l.hb >= MIN_LIFT_RISE_M);
  if (real.length < 2) return null;
  const lowest = Math.min(...real.map((l) => l.hb));
  const base = centroid(real.filter((l) => l.hb <= lowest + BASE_BAND_M).map((l) => l.bottom));
  const top = [...highs].sort((a, b) => b.h - a.h).slice(0, Math.max(1, Math.ceil(highs.length / 4)));
  const high = centroid(top.map((t) => t.p));
  const rise = top.reduce((s, t) => s + t.h, 0) / top.length - lowest;
  const way = bearingOf(base, high);
  if (rise < MIN_RISE_M || way.m < MIN_REACH_M) return null;
  return { bearing: Math.round(way.deg), base };
}

/** Uphill at a spot (the way up its fall line), or null where it is too flat to say or there are no heights. */
export async function uphillAt(lon: number, lat: number): Promise<number | null> {
  const dLat = SPOT_HALF_M / M_PER_DEG;
  const dLon = SPOT_HALF_M / (M_PER_DEG * Math.cos((lat * Math.PI) / 180));
  let h: Float32Array;
  try {
    h = await heightsAt([[lon + dLon, lat], [lon - dLon, lat], [lon, lat + dLat], [lon, lat - dLat]], SPOT_Z);
  } catch {
    return null;
  }
  if (![...h].every(Number.isFinite)) return null;
  const gE = (h[0] - h[1]) / (2 * SPOT_HALF_M), gN = (h[2] - h[3]) / (2 * SPOT_HALF_M);
  if ((Math.atan(Math.hypot(gE, gN)) * 180) / Math.PI < MIN_SLOPE_DEG) return null;
  return Math.round(((Math.atan2(gE, gN) * 180) / Math.PI + 360) % 360);
}

// The facing is kept per resort and package version, so the next visit opens
// looking up the mountain at once instead of turning once the heights load.
const key = (resortId: string) => `corduroy.facing.${resortId}`;

export function savedFacing(resortId: string, version: string): Facing | null {
  try {
    const j = JSON.parse(localStorage.getItem(key(resortId)) ?? 'null');
    return j && j.v === version && typeof j.bearing === 'number' ? { bearing: j.bearing, base: j.base } : null;
  } catch { return null; }
}

export function saveFacing(resortId: string, version: string, f: Facing | null) {
  try {
    if (f) localStorage.setItem(key(resortId), JSON.stringify({ v: version, ...f }));
    else localStorage.removeItem(key(resortId));
  } catch { /* fine */ }
}
