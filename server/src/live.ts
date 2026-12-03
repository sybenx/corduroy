// What a riding rider is on right now (contract 0.8.0, `LastSeen.activity`),
// their current speed, and when their phone will stop on its own. Worked
// out on each live ping from its fix, the fix before it and the resort map.
import type { LiveActivity, Point, Tunables } from './contract.js';
import { bbox } from './geo.js';
import { loadFeatures, type Features } from './processing/features.js';
import { haversine, makeProjection, newProj, projX, projY, segDist2, type Projection } from './processing/geo.js';
import { resortFeatures } from './packages.js';
import type { ResortRow } from './store.js';
import { localDate, zonedTime } from './time.js';
import type { GeoJsonPolygon } from './contract.js';

/** A fix this far from a lift line (plus its accuracy, capped) can be on it. */
const LIFT_TOL_M = 25;
const ACC_CAP_M = 25;
/** Riding up a lift: this much progress up the line between two fixes... */
const LIFT_MIN_PROGRESS_M = 20;
/** ...at a lift's speed (a magic carpet crawls, a gondola does about 6 m/s). */
const LIFT_MIN_MPS = 0.4;
const LIFT_MAX_MPS = 8;
/** Already on a lift: still on it while near the line and not past the top (a stopped chair). */
const LIFT_TOP_MARGIN_M = 15;
/** A run counts within this of its centerline (plus accuracy, capped). */
const RUN_TOL_M = 30;
/** Standing in a run drawn as an area costs this much against centerlines. */
const AREA_PENALTY_M = 10;
/** Unnamed connectors lose to a named run this much farther away. */
const UNNAMED_PENALTY_M = 15;
/** The run the rider was already on wins ties by this much. */
const STAY_BONUS_M = 10;
/** The fix before, for progress and speed: at least this much older... */
export const PREV_MIN_MS = 10_000;
/** ...and at most this much. */
export const PREV_MAX_MS = 240_000;
/** Speed from two fixes only when they are this close in time. */
const SPEED_SPAN_MS = 120_000;

export interface PrevFix { t: number; lat: number; lon: number }

interface Loaded { version: string; proj: Projection; F: Features | null }

export class LiveMatcher {
  private cache = new Map<string, Loaded>();

  constructor(private packagesDir: string) {}

  private load(r: ResortRow): Loaded {
    const hit = this.cache.get(r.id);
    if (hit && hit.version === r.package_version) return hit;
    const [w, s, e, n] = bbox(JSON.parse(r.boundary) as GeoJsonPolygon);
    const proj = makeProjection((s + n) / 2, (w + e) / 2);
    let F: Features | null = null;
    try {
      F = loadFeatures(resortFeatures(this.packagesDir, r), proj);
    } catch {
      F = null;
    }
    const out = { version: r.package_version, proj, F };
    this.cache.set(r.id, out);
    return out;
  }

  /** The run or lift at `fix`, or null when the map cannot tell. Never throws. */
  activity(r: ResortRow, fix: Point, prev: PrevFix | null, last: LiveActivity | null): LiveActivity | null {
    try {
      const { proj, F } = this.load(r);
      if (!F) return null;
      return onLift(F, proj, fix, prev, last) ?? onRun(F, proj, fix, last);
    } catch {
      return null;
    }
  }
}

function onLift(F: Features, proj: Projection, fix: Point, prev: PrevFix | null, last: LiveActivity | null): LiveActivity | null {
  if (!prev || !F.lifts.length) return null;
  const dt = fix.t - prev.t;
  if (dt < PREV_MIN_MS || dt > PREV_MAX_MS) return null;
  const x = projX(proj, fix.lon), y = projY(proj, fix.lat);
  const px = projX(proj, prev.lon), py = projY(proj, prev.lat);
  const tol = LIFT_TOL_M + Math.min(fix.acc ?? 0, ACC_CAP_M);
  const a = newProj(), b = newProj();
  let best: { score: number; act: LiveActivity } | null = null;
  for (const L of F.lifts) {
    if (x < L.line.minX - tol || x > L.line.maxX + tol || y < L.line.minY - tol || y > L.line.maxY + tol) continue;
    L.line.project(x, y, a);
    if (a.d > tol) continue;
    L.line.project(px, py, b);
    if (b.d > tol) continue;
    const progress = a.s - b.s;
    const v = progress / (dt / 1000);
    const riding = progress >= LIFT_MIN_PROGRESS_M && v >= LIFT_MIN_MPS && v <= LIFT_MAX_MPS;
    // A stopped chair: the rider was already on this lift and has not gone down or off the top.
    const stalled = last?.type === 'lift' && L.osmId !== null && last.osm_id === L.osmId && progress > -5 && a.s < L.line.length - LIFT_TOP_MARGIN_M;
    if (!riding && !stalled) continue;
    const score = a.d + b.d;
    if (!best || score < best.score) best = { score, act: { type: 'lift', osm_id: L.osmId, name: L.name } };
  }
  return best?.act ?? null;
}

function onRun(F: Features, proj: Projection, fix: Point, last: LiveActivity | null): LiveActivity | null {
  if (!F.pistes.length) return null;
  const x = projX(proj, fix.lon), y = projY(proj, fix.lat);
  const tol = RUN_TOL_M + Math.min(fix.acc ?? 0, ACC_CAP_M);
  const raw = new Map<number, number>();
  const take = (piste: number, d: number) => {
    if (d > tol) return;
    const was = raw.get(piste);
    if (was === undefined || d < was) raw.set(piste, d);
  };
  for (const s of F.segIndex.query(x, y, tol, [])) take(s.piste, Math.sqrt(segDist2(x, y, s.ax, s.ay, s.bx, s.by)));
  for (const it of F.areaIndex.query(x, y, tol, [])) take(it.piste, it.poly.contains(x, y) ? AREA_PENALTY_M : it.poly.edgeDist(x, y) + AREA_PENALTY_M);
  let pick = -1, pickScore = Infinity;
  for (const [i, d] of raw) {
    const p = F.pistes[i];
    let score = d + (p.name ? 0 : UNNAMED_PENALTY_M);
    if (last?.type === 'run' && p.osmId !== null && last.osm_id === p.osmId) score -= STAY_BONUS_M;
    if (score < pickScore) { pick = i; pickScore = score; }
  }
  if (pick < 0) return null;
  const p = F.pistes[pick];
  return { type: 'run', osm_id: p.osmId, name: p.name, difficulty: p.difficulty };
}

/** Current speed: the fix's own, else from the fix before when they are close in time. */
export function speedOf(fix: Point, prev: PrevFix | null): number | null {
  if (typeof fix.spd === 'number' && Number.isFinite(fix.spd) && fix.spd >= 0) return fix.spd;
  if (!prev) return null;
  const dt = fix.t - prev.t;
  if (dt < 1000 || dt > SPEED_SPAN_MS) return null;
  return Math.round((haversine(prev.lat, prev.lon, fix.lat, fix.lon) / (dt / 1000)) * 100) / 100;
}

/** When the resort's day is over on the local date of `now`: lifts-close plus `day_over_after_min`. */
export function dayOverAt(r: Pick<ResortRow, 'timezone' | 'lifts_close'>, tun: Pick<Tunables, 'day_over_after_min'>, now = Date.now()): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(r.lifts_close);
  if (!m) return null;
  try {
    return zonedTime(localDate(now, r.timezone), r.timezone, Number(m[1]), Number(m[2])) + tun.day_over_after_min * 60_000;
  } catch {
    return null;
  }
}
