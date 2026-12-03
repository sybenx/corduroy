// Which lifts lead to each run (contract 0.8.0, package file `access`), for
// "Get there on Chair 11" on a run's card. Worked out from the drawn map:
// OSM draws lifts bottom to top and downhill runs top to bottom, so a lift
// leads to a run that starts near the lift's top (or passes right by it),
// and a run leads on to the runs that start along it.
import type { ResortFeatures } from './processing/index.js';
import { loadFeatures, type Features } from './processing/features.js';
import { makeProjection, segDist2 } from './processing/geo.js';

/** A run whose top is this close to a lift's top is reached from that lift. */
const TOP_NEAR_M = 150;
/** A run passing this close to a lift's top is reached from it too (joined partway). */
const PASS_NEAR_M = 40;
/** A run starting this close to another run is reached from that run. */
const LINK_NEAR_M = 40;
/** Runs in between, at most. */
const MAX_DEPTH = 8;
/** Lifts listed per run. */
const MAX_LIFTS = 3;

export interface Access { package_version: string; runs: Record<string, string[]> }

interface Pt { x: number; y: number }

/** Distance from a point to a run: to its lines, or 0 inside one of its areas. */
function distTo(F: Features, piste: number, p: Pt): number {
  const P = F.pistes[piste];
  let best = Infinity;
  for (const l of P.lines) best = Math.min(best, l.dist(p.x, p.y));
  for (const a of P.areas) best = Math.min(best, a.contains(p.x, p.y) ? 0 : a.edgeDist(p.x, p.y));
  return best;
}

/** Where a run can be entered: the first point of each drawn line; areas anywhere. */
function tops(F: Features, piste: number): Pt[] {
  return F.pistes[piste].lines.map((l) => ({ x: l.xs[0], y: l.ys[0] }));
}

/** Runs near a point, with their distance, from the spatial indexes. */
function near(F: Features, p: Pt, r: number): Map<number, number> {
  const out = new Map<number, number>();
  const take = (i: number, d: number) => {
    if (d <= r && d < (out.get(i) ?? Infinity)) out.set(i, d);
  };
  for (const s of F.segIndex.query(p.x, p.y, r, [])) take(s.piste, Math.sqrt(segDist2(p.x, p.y, s.ax, s.ay, s.bx, s.by)));
  for (const a of F.areaIndex.query(p.x, p.y, r, [])) take(a.piste, a.poly.contains(p.x, p.y) ? 0 : a.poly.edgeDist(p.x, p.y));
  return out;
}

export function computeAccess(rf: ResortFeatures | null, packageVersion: string): Access {
  const out: Access = { package_version: packageVersion, runs: {} };
  if (!rf) return out;
  // A projection around the middle of everything drawn.
  let sx = 0, sy = 0, n = 0;
  for (const fc of [rf.lifts, rf.runs]) {
    for (const f of fc?.features ?? []) {
      const g = f?.geometry as { coordinates?: unknown } | null;
      const c = firstCoord(g?.coordinates);
      if (c) { sx += c[0]; sy += c[1]; n++; }
    }
  }
  if (!n) return out;
  const F = loadFeatures(rf, makeProjection(sy / n, sx / n));
  if (!F || !F.lifts.length || !F.pistes.length) return out;

  // Run to run: B follows A when B's top lies along A.
  const next: number[][] = F.pistes.map(() => []);
  for (let b = 0; b < F.pistes.length; b++) {
    for (const t of tops(F, b)) {
      for (const [a] of near(F, t, LINK_NEAR_M)) if (a !== b && !next[a].includes(b)) next[a].push(b);
    }
  }

  // Lift by lift: the runs reached from its top, then onward.
  const best = new Map<number, Array<{ lift: string; depth: number; dist: number }>>();
  for (const L of F.lifts) {
    if (!L.osmId) continue;
    const top: Pt = { x: L.line.xs[L.line.xs.length - 1], y: L.line.ys[L.line.ys.length - 1] };
    const depth = new Map<number, number>();
    const dist = new Map<number, number>();
    const queue: number[] = [];
    // Runs that start near the top, or pass right by it.
    for (let i = 0; i < F.pistes.length; i++) {
      const P = F.pistes[i];
      let d = Infinity;
      for (const t of tops(F, i)) d = Math.min(d, Math.hypot(t.x - top.x, t.y - top.y));
      const reach = d <= TOP_NEAR_M || (P.areas.length > 0 && distTo(F, i, top) <= TOP_NEAR_M) || distTo(F, i, top) <= PASS_NEAR_M;
      if (!reach) continue;
      depth.set(i, 0);
      dist.set(i, Math.min(d, distTo(F, i, top)));
      queue.push(i);
    }
    while (queue.length) {
      const a = queue.shift()!;
      const da = depth.get(a)!;
      if (da >= MAX_DEPTH) continue;
      for (const b of next[a]) {
        if (depth.has(b)) continue;
        depth.set(b, da + 1);
        dist.set(b, dist.get(a)!);
        queue.push(b);
      }
    }
    // One lift drawn in pieces counts once, at its best.
    const key = L.osmId;
    for (const [i, d] of depth) {
      const list = best.get(i) ?? [];
      const have = list.find((x) => x.lift === key);
      const cand = { lift: key, depth: d, dist: dist.get(i)! };
      if (!have) list.push(cand);
      else if (d < have.depth || (d === have.depth && cand.dist < have.dist)) Object.assign(have, cand);
      best.set(i, list);
    }
  }

  for (const [i, list] of best) {
    const id = F.pistes[i].osmId;
    if (!id) continue;
    list.sort((a, b) => a.depth - b.depth || a.dist - b.dist);
    const minDepth = list[0].depth;
    // The lifts that get there most directly, and those one run further.
    const lifts = list.filter((x) => x.depth <= minDepth + 1).slice(0, MAX_LIFTS).map((x) => x.lift);
    const prior = out.runs[id] ?? [];
    out.runs[id] = [...new Set([...prior, ...lifts])].slice(0, MAX_LIFTS);
  }
  return out;
}

function firstCoord(c: unknown): [number, number] | null {
  let v = c;
  while (Array.isArray(v) && Array.isArray(v[0])) v = v[0];
  return Array.isArray(v) && typeof v[0] === 'number' && typeof v[1] === 'number' ? [v[0], v[1]] : null;
}
