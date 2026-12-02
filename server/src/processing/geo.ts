// Small geometry kit: a local flat projection (meters) good to well under
// 0.1% across a resort, plus polylines, polygons and a grid index.

export const R_EARTH = 6371008.8;
const DEG = Math.PI / 180;

export interface Projection {
  lat0: number;
  lon0: number;
  kx: number;
  ky: number;
}

export function makeProjection(lat0: number, lon0: number): Projection {
  return { lat0, lon0, kx: Math.cos(lat0 * DEG) * DEG * R_EARTH, ky: DEG * R_EARTH };
}

function wrapLon(d: number): number {
  return d > 180 ? d - 360 : d < -180 ? d + 360 : d;
}

export function projX(pr: Projection, lon: number): number {
  return wrapLon(lon - pr.lon0) * pr.kx;
}
export function projY(pr: Projection, lat: number): number {
  return (lat - pr.lat0) * pr.ky;
}

export function unproject(pr: Projection, x: number, y: number): [number, number] {
  return [pr.lon0 + x / pr.kx, pr.lat0 + y / pr.ky];
}

/** Great-circle distance in meters. */
export function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * DEG;
  const dLon = (lon2 - lon1) * DEG;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(a)));
}

// ---------------------------------------------------------------- polylines

/** A projected polyline with cumulative lengths, for projecting points onto it. */
export class Polyline {
  readonly xs: Float64Array;
  readonly ys: Float64Array;
  readonly cum: Float64Array;
  readonly length: number;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;

  constructor(xs: number[], ys: number[]) {
    // Drop repeated vertices so every segment has a direction.
    const X: number[] = [];
    const Y: number[] = [];
    for (let i = 0; i < xs.length; i++) {
      if (X.length && Math.abs(X[X.length - 1] - xs[i]) < 1e-6 && Math.abs(Y[Y.length - 1] - ys[i]) < 1e-6) continue;
      X.push(xs[i]);
      Y.push(ys[i]);
    }
    this.xs = Float64Array.from(X);
    this.ys = Float64Array.from(Y);
    this.cum = new Float64Array(X.length);
    for (let i = 1; i < X.length; i++) this.cum[i] = this.cum[i - 1] + Math.hypot(X[i] - X[i - 1], Y[i] - Y[i - 1]);
    this.length = X.length ? this.cum[X.length - 1] : 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < X.length; i++) {
      if (X[i] < minX) minX = X[i];
      if (X[i] > maxX) maxX = X[i];
      if (Y[i] < minY) minY = Y[i];
      if (Y[i] > maxY) maxY = Y[i];
    }
    this.minX = minX;
    this.maxX = maxX;
    this.minY = minY;
    this.maxY = maxY;
  }

  get valid(): boolean {
    return this.xs.length >= 2 && this.length > 0;
  }

  /**
   * Nearest point on the line: distance `d`, position along it `s`, and the
   * unit tangent (in drawn direction) of the segment it falls on. Beyond the
   * ends, `s` is clamped and `d` is the distance to the end vertex.
   */
  project(x: number, y: number, out: LineProj): LineProj {
    let best = Infinity;
    let bs = 0;
    let btx = 1;
    let bty = 0;
    const n = this.xs.length;
    for (let i = 0; i + 1 < n; i++) {
      const ax = this.xs[i];
      const ay = this.ys[i];
      const dx = this.xs[i + 1] - ax;
      const dy = this.ys[i + 1] - ay;
      const l2 = dx * dx + dy * dy;
      let u = ((x - ax) * dx + (y - ay) * dy) / l2;
      if (u < 0) u = 0;
      else if (u > 1) u = 1;
      const px = ax + u * dx - x;
      const py = ay + u * dy - y;
      const d2 = px * px + py * py;
      if (d2 < best) {
        best = d2;
        const l = Math.sqrt(l2);
        bs = this.cum[i] + u * l;
        btx = dx / l;
        bty = dy / l;
      }
    }
    out.d = Math.sqrt(best);
    out.s = bs;
    out.tx = btx;
    out.ty = bty;
    return out;
  }

  /** Distance from a point to the line only (cheaper bookkeeping). */
  dist(x: number, y: number): number {
    let best = Infinity;
    const n = this.xs.length;
    for (let i = 0; i + 1 < n; i++) {
      const d = segDist2(x, y, this.xs[i], this.ys[i], this.xs[i + 1], this.ys[i + 1]);
      if (d < best) best = d;
    }
    return Math.sqrt(best);
  }

  /** Point at distance s along the line. */
  at(s: number): [number, number] {
    const n = this.xs.length;
    if (s <= 0) return [this.xs[0], this.ys[0]];
    if (s >= this.length) return [this.xs[n - 1], this.ys[n - 1]];
    let i = 0;
    while (i + 1 < n && this.cum[i + 1] < s) i++;
    const seg = this.cum[i + 1] - this.cum[i];
    const u = seg > 0 ? (s - this.cum[i]) / seg : 0;
    return [this.xs[i] + u * (this.xs[i + 1] - this.xs[i]), this.ys[i] + u * (this.ys[i + 1] - this.ys[i])];
  }
}

export interface LineProj {
  d: number;
  s: number;
  tx: number;
  ty: number;
}

export function newProj(): LineProj {
  return { d: 0, s: 0, tx: 1, ty: 0 };
}

/** Squared distance from (x,y) to segment a-b. */
export function segDist2(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let u = l2 > 0 ? ((x - ax) * dx + (y - ay) * dy) / l2 : 0;
  if (u < 0) u = 0;
  else if (u > 1) u = 1;
  const px = ax + u * dx - x;
  const py = ay + u * dy - y;
  return px * px + py * py;
}

// ---------------------------------------------------------------- polygons

/** A projected polygon (outer ring plus holes). */
export class Polygon {
  readonly rings: Array<{ xs: Float64Array; ys: Float64Array }>;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;

  constructor(rings: Array<{ xs: number[]; ys: number[] }>) {
    this.rings = rings.filter((r) => r.xs.length >= 3).map((r) => ({ xs: Float64Array.from(r.xs), ys: Float64Array.from(r.ys) }));
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const outer = this.rings[0];
    if (outer) {
      for (let i = 0; i < outer.xs.length; i++) {
        minX = Math.min(minX, outer.xs[i]);
        maxX = Math.max(maxX, outer.xs[i]);
        minY = Math.min(minY, outer.ys[i]);
        maxY = Math.max(maxY, outer.ys[i]);
      }
    }
    this.minX = minX;
    this.minY = minY;
    this.maxX = maxX;
    this.maxY = maxY;
  }

  get valid(): boolean {
    return this.rings.length > 0;
  }

  contains(x: number, y: number): boolean {
    if (!this.rings.length || x < this.minX || x > this.maxX || y < this.minY || y > this.maxY) return false;
    if (!inRing(x, y, this.rings[0].xs, this.rings[0].ys)) return false;
    for (let h = 1; h < this.rings.length; h++) if (inRing(x, y, this.rings[h].xs, this.rings[h].ys)) return false;
    return true;
  }

  /** Distance to the nearest edge (0 inside is not implied; check contains first). */
  edgeDist(x: number, y: number): number {
    let best = Infinity;
    for (const r of this.rings) {
      const n = r.xs.length;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const d = segDist2(x, y, r.xs[j], r.ys[j], r.xs[i], r.ys[i]);
        if (d < best) best = d;
      }
    }
    return Math.sqrt(best);
  }
}

function inRing(x: number, y: number, xs: Float64Array, ys: Float64Array): boolean {
  let inside = false;
  const n = xs.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    if (ys[i] > y !== ys[j] > y && x < ((xs[j] - xs[i]) * (y - ys[i])) / (ys[j] - ys[i]) + xs[i]) inside = !inside;
  }
  return inside;
}

// ---------------------------------------------------------------- grid index

/** Buckets items by the grid cells their bounding boxes touch. */
export class GridIndex<T> {
  private cells = new Map<number, T[]>();
  constructor(private size: number) {}

  private key(ix: number, iy: number): number {
    // Resorts span a few tens of km: cell indices stay far inside this packing.
    return (ix + 32768) * 65536 + (iy + 32768);
  }

  insert(minX: number, minY: number, maxX: number, maxY: number, item: T): void {
    const s = this.size;
    const x0 = Math.floor(minX / s);
    const x1 = Math.floor(maxX / s);
    const y0 = Math.floor(minY / s);
    const y1 = Math.floor(maxY / s);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 40000) return; // absurd extent: skip rather than hang
    for (let ix = x0; ix <= x1; ix++) {
      for (let iy = y0; iy <= y1; iy++) {
        const k = this.key(ix, iy);
        let list = this.cells.get(k);
        if (!list) this.cells.set(k, (list = []));
        list.push(item);
      }
    }
  }

  /** Items whose boxes may lie within r of (x, y). May contain duplicates. */
  query(x: number, y: number, r: number, out: T[]): T[] {
    out.length = 0;
    const s = this.size;
    const x0 = Math.floor((x - r) / s);
    const x1 = Math.floor((x + r) / s);
    const y0 = Math.floor((y - r) / s);
    const y1 = Math.floor((y + r) / s);
    for (let ix = x0; ix <= x1; ix++) {
      for (let iy = y0; iy <= y1; iy++) {
        const list = this.cells.get(this.key(ix, iy));
        if (list) for (const it of list) out.push(it);
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------- small stats

export function median(a: ArrayLike<number>): number {
  const n = a.length;
  if (!n) return NaN;
  const s = Float64Array.from(a).sort();
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

export function quantile(a: ArrayLike<number>, q: number): number {
  const n = a.length;
  if (!n) return NaN;
  const s = Float64Array.from(a).sort();
  const pos = Math.min(n - 1, Math.max(0, q * (n - 1)));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
