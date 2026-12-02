// A scripted rider on Test Peak: 1 Hz ground truth (position, altitude,
// speed) plus the segments a person would say happened. Sensor models in
// sensors.ts turn this into what devices report.
import { along, liftAlt, pathLength, terrain, type LiftDef, type XY } from './world.js';

export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0 || 1;
  }
  next(): number {
    // mulberry32
    let t = (this.s = (this.s + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  range(a: number, b: number): number {
    return a + (b - a) * this.next();
  }
  normal(): number {
    const u = Math.max(1e-12, this.next());
    const v = this.next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
}

export type SegType = 'run' | 'lift' | 'idle';
export type Env = 'open' | 'trees' | 'cabin' | 'indoor';

export interface Sample {
  t: number;
  x: number;
  y: number;
  z: number;
  /** True speed, m/s. */
  v: number;
  env: Env;
  /** Phone GPS forced off (paused indoors). */
  off: boolean;
  type: SegType;
}

export interface TruthSeg {
  type: SegType;
  start: number;
  end: number;
  /** Expected matched name: a string, null for "no name", undefined for "do not check". */
  name?: string | null;
}

export interface Jump {
  t: number;
  airtime_ms: number;
}

export interface SkiOpts {
  name?: string | null;
  vBase?: number;
  turnA?: number;
  turnL?: number;
  /** Speed swing through each turn, as a share of speed (fastest crossing the fall line). */
  speedMod?: number;
  stops?: Array<{ at: number; dur: number }>;
  jumps?: Array<{ at: number; air: number }>;
  env?: Env;
  type?: SegType;
  /** Hold this speed whatever the grade, braking or tucking (m/s). */
  steady?: number;
  /** Come to a stop at the end (default true). */
  endStop?: boolean;
}

export class Rider {
  t: number;
  x: number;
  y: number;
  z: number;
  v = 0;
  samples: Sample[] = [];
  truth: TruthSeg[] = [];
  jumps: Jump[] = [];
  readonly rng: Rng;

  constructor(t0: number, start: XY, seed: number) {
    this.t = t0;
    this.x = start[0];
    this.y = start[1];
    this.z = terrain(start[0], start[1]);
    this.rng = new Rng(seed);
  }

  /** Opens or extends a truth segment. Lifts only merge with the same lift. */
  private seg(type: SegType, name: string | null | undefined): void {
    const last = this.truth[this.truth.length - 1];
    const merge = last && last.type === type && (type !== 'lift' || last.name === name) && last.end >= this.t - 1500;
    if (merge) {
      if (last.name === undefined && name !== undefined) last.name = name;
      return;
    }
    this.truth.push({ type, start: this.t, end: this.t, name });
  }

  private push(type: SegType, env: Env, off = false): void {
    this.samples.push({ t: this.t, x: this.x, y: this.y, z: this.z, v: this.v, env, off, type });
    this.truth[this.truth.length - 1].end = this.t;
    this.t += 1000;
  }

  /** Sets the expected name of the current truth segment. */
  expectName(name: string | null): this {
    this.truth[this.truth.length - 1].name = name;
    return this;
  }

  stand(durS: number, o: { type?: SegType; env?: Env; off?: boolean; name?: string | null } = {}): this {
    const type = o.type ?? 'idle';
    this.seg(type, o.name);
    this.v = 0;
    for (let i = 0; i < durS; i++) this.push(type, o.env ?? 'open', o.off);
    return this;
  }

  /** Phone paused indoors (lunch): the rider stays put, GPS is off. */
  gap(durS: number): this {
    return this.stand(durS, { env: 'indoor', off: true });
  }

  /** Indoors with the phone still tracking (lunch in a lodge): GPS wanders around the table. */
  lodge(durS: number): this {
    return this.stand(durS, { env: 'indoor' });
  }

  /** Move along a path at a steady pace (walking, skating, hiking). */
  move(path: XY[], speed: number, o: { type?: SegType; env?: Env; wobble?: number; z?: (x: number, y: number) => number; pauseEvery?: number; pauseS?: number } = {}): this {
    const type = o.type ?? 'idle';
    this.seg(type, undefined);
    this.checkStart(path[0]);
    const L = pathLength(path);
    let s = 0;
    let sinceRest = 0;
    while (s < L) {
      if (o.pauseEvery && sinceRest >= o.pauseEvery) {
        this.v = 0;
        for (let i = 0; i < (o.pauseS ?? 5); i++) this.push(type, o.env ?? 'open');
        sinceRest = 0;
      }
      this.v = Math.max(0.1, speed * (1 + (o.wobble ?? 0.1) * Math.sin(this.t / 700)));
      s = Math.min(L, s + this.v);
      const { p } = along(path, s);
      this.x = p[0];
      this.y = p[1];
      this.z = (o.z ?? terrain)(p[0], p[1]);
      this.push(type, o.env ?? 'open');
      sinceRest++;
    }
    this.v = 0;
    return this;
  }

  walk(path: XY[], speed = 1.2): this {
    return this.move(path, speed, { type: 'idle' });
  }

  /** Lift line: stand, shuffle a couple of meters, stand again, toward the loading point. */
  queue(durS: number, toward: XY): this {
    this.seg('idle', undefined);
    const end = this.t + durS * 1000;
    while (this.t < end) {
      const standS = Math.round(this.rng.range(10, 25));
      this.v = 0;
      for (let i = 0; i < standS && this.t < end; i++) this.push('idle', 'open');
      const d = Math.hypot(toward[0] - this.x, toward[1] - this.y);
      const stepM = Math.min(d, this.rng.range(1.5, 3.5));
      if (stepM < 0.5) continue;
      const ux = (toward[0] - this.x) / d;
      const uy = (toward[1] - this.y) / d;
      let moved = 0;
      while (moved < stepM && this.t < end) {
        this.v = 0.8;
        moved += 0.8;
        this.x += ux * 0.8;
        this.y += uy * 0.8;
        this.push('idle', 'open');
      }
    }
    this.v = 0;
    return this;
  }

  private checkStart(p: XY): void {
    const d = Math.hypot(p[0] - this.x, p[1] - this.y);
    if (d > 60) throw new Error(`script jumps ${d.toFixed(0)} m at t=${this.t}`);
  }

  /**
   * Ride a lift from fraction `from` to `to` of its length (to < from rides
   * down). Detachable lifts load and unload slowly; gondolas crawl through
   * mid-stations; a stall stops the lift for `stallS` seconds.
   */
  ride(l: LiftDef, o: { from?: number; to?: number; stallAt?: number; stallS?: number } = {}): this {
    const from = o.from ?? 0;
    const to = o.to ?? 1;
    const L = pathLength(l.pts);
    const dir = to >= from ? 1 : -1;
    let s = from * L;
    const sEnd = to * L;
    this.checkStart(along(l.pts, s).p);
    this.seg('lift', l.name);
    const env: Env = l.kind === 'gondola' || l.kind === 'cable_car' ? 'cabin' : 'open';
    const mids: number[] = [];
    let acc = 0;
    for (let i = 1; i + 1 < l.pts.length; i++) {
      acc += Math.hypot(l.pts[i][0] - l.pts[i - 1][0], l.pts[i][1] - l.pts[i - 1][1]);
      mids.push(acc);
    }
    let v = l.detachable ? 1 : l.speed;
    let stalled = false;
    let stallLeft = o.stallS ?? 0;
    const startS = s;
    for (;;) {
      const travelled = Math.abs(s - startS);
      const left = Math.abs(sEnd - s);
      let target = l.speed;
      if (l.detachable && (travelled < 12 || left < 20)) target = 1;
      for (const m of mids) if (Math.abs(s - m) < 25 && Math.abs(sEnd - m) > 30 && Math.abs(startS - m) > 30) target = 0.4;
      if (o.stallAt !== undefined && !stalled && Math.abs(s - startS) >= Math.abs(o.stallAt * L - startS)) stalled = true;
      if (stalled && stallLeft > 0) {
        target = 0;
        if (v <= 0.01) stallLeft--;
      }
      const dv = target - v;
      v += l.detachable || stalled ? Math.max(-1.2, Math.min(0.6, dv)) : dv;
      if (v < 0.005) v = 0;
      s += dir * v;
      const done = dir > 0 ? s >= sEnd : s <= sEnd;
      if (done) s = sEnd;
      const { p } = along(l.pts, s);
      this.x = p[0];
      this.y = p[1];
      this.z = liftAlt(l, s / L);
      this.v = v;
      this.push('lift', env);
      if (done) break;
    }
    this.v = 1;
    return this;
  }

  /** Ski a path with turns, speed set by the slope, optional stops and jumps. */
  ski(path: XY[], o: SkiOpts = {}): this {
    const type = o.type ?? 'run';
    this.seg(type, o.name);
    this.checkStart(path[0]);
    const L = pathLength(path);
    const A = o.turnA ?? 8;
    const lam = o.turnL ?? 60;
    const vBase = o.vBase ?? 10;
    const stops = [...(o.stops ?? [])].sort((a, b) => a.at - b.at);
    const jumps = [...(o.jumps ?? [])].sort((a, b) => a.at - b.at);
    let s = 0;
    let v = Math.max(this.v, 0.5);
    let e = 0;
    const env = o.env ?? 'open';
    while (s < L) {
      const { p, dir } = along(path, s);
      const ahead = along(path, Math.min(L, s + 10)).p;
      const run = Math.max(1, Math.hypot(ahead[0] - p[0], ahead[1] - p[1]));
      const grade = (terrain(p[0], p[1]) - terrain(ahead[0], ahead[1])) / run;
      e = 0.95 * e + 0.05 * this.rng.normal() * 0.6;
      let target = o.steady ? o.steady * (1 + 0.2 * e) : vBase * Math.min(1.6, Math.max(0.25, 0.35 + 2 * grade)) * (1 + e);
      if (o.endStop !== false && L - s < 25) target = Math.min(target, Math.max(0.6, (L - s) / 4));
      if (stops.length && s >= stops[0].at * L) {
        const st = stops.shift()!;
        while (v > 0) {
          v = Math.max(0, v - 2.5);
          s += v;
          this.place(path, s, A, lam, L);
          this.v = v;
          this.push(type, env);
        }
        for (let i = 0; i < st.dur; i++) this.push(type, env);
        v = 0.5;
        continue;
      }
      v += Math.max(-2.5, Math.min(1.2, target - v));
      v = Math.max(0.3, v);
      const taper = Math.min(1, s / 30, (L - s) / 30);
      const dOff = A * taper * ((2 * Math.PI) / lam) * Math.cos((2 * Math.PI * s) / lam);
      const vNow = v * (1 + (o.speedMod ?? 0.15) * taper * Math.cos((4 * Math.PI * s) / lam));
      s = Math.min(L, s + vNow / Math.sqrt(1 + dOff * dOff));
      this.place(path, s, A, lam, L);
      this.v = vNow;
      this.push(type, env);
      if (jumps.length && s >= jumps[0].at * L) this.jumps.push({ t: this.t - 1000, airtime_ms: jumps.shift()!.air });
      void dir;
    }
    this.v = o.endStop === false ? v : 0;
    return this;
  }

  private place(path: XY[], s: number, A: number, lam: number, L: number): void {
    const { p, dir } = along(path, s);
    const taper = Math.max(0, Math.min(1, s / 30, (L - s) / 30));
    const off = A * taper * Math.sin((2 * Math.PI * s) / lam);
    this.x = p[0] - dir[1] * off;
    this.y = p[1] + dir[0] * off;
    this.z = terrain(this.x, this.y);
  }

  /** Car or bus along a road: accelerates, slows for bends, waits at stops. */
  drive(path: XY[], o: { speed?: number; stops?: number[]; stopS?: number; z?: (x: number, y: number) => number } = {}): this {
    this.seg('idle', undefined);
    this.checkStart(path[0]);
    const L = pathLength(path);
    const vmax = o.speed ?? 11;
    const stops = [...(o.stops ?? [])].sort((a, b) => a - b);
    const bends: number[] = [];
    let acc = 0;
    for (let i = 1; i + 1 < path.length; i++) {
      acc += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
      bends.push(acc);
    }
    let s = 0;
    let v = 0;
    while (s < L) {
      let target = vmax;
      for (const b of bends) if (Math.abs(s - b) < 40) target = Math.min(target, 5);
      if (L - s < 30) target = Math.min(target, Math.max(1, (L - s) / 4));
      if (stops.length && s >= stops[0] * L) {
        stops.shift();
        while (v > 0) {
          v = Math.max(0, v - 2);
          s += v;
          this.placeRoad(path, s, o.z);
          this.v = v;
          this.push('idle', 'open');
        }
        for (let i = 0; i < (o.stopS ?? 30); i++) this.push('idle', 'open');
      }
      v += Math.max(-2, Math.min(1.5, target - v));
      s = Math.min(L, s + v);
      this.placeRoad(path, s, o.z);
      this.v = v;
      this.push('idle', 'open');
    }
    this.v = 0;
    return this;
  }

  private placeRoad(path: XY[], s: number, z?: (x: number, y: number) => number): void {
    const { p } = along(path, s);
    this.x = p[0];
    this.y = p[1];
    this.z = (z ?? terrain)(p[0], p[1]);
  }

  /** Truth top speed over runs: the best speed held for 2 s (two fixes). */
  topRunSpeed(clip?: [number, number]): number {
    let best = 0;
    for (let i = 1; i < this.samples.length; i++) {
      const a = this.samples[i - 1];
      const b = this.samples[i];
      if (a.type !== 'run' || b.type !== 'run') continue;
      if (clip && (a.t < clip[0] || b.t > clip[1])) continue;
      best = Math.max(best, Math.min(a.v, b.v));
    }
    return best;
  }

  /** Truth distance skied: 3D path over runs. */
  runDistance(segs: TruthSeg[] = this.truth): number {
    let total = 0;
    for (const seg of segs) {
      if (seg.type !== 'run') continue;
      let prev: Sample | null = null;
      for (const s of this.samples) {
        if (s.t < seg.start || s.t > seg.end) continue;
        if (prev) total += Math.hypot(s.x - prev.x, s.y - prev.y, s.z - prev.z);
        prev = s;
      }
    }
    return total;
  }

  /** Truth descent over runs: sum of drops, ignoring wiggles under 1 m. */
  runVertical(segs: TruthSeg[] = this.truth): number {
    let total = 0;
    for (const seg of segs) {
      if (seg.type !== 'run') continue;
      total += descent(this.samples.filter((s) => s.t >= seg.start && s.t <= seg.end).map((s) => s.z), 1);
    }
    return total;
  }
}

/** Sum of drops in a profile, counting a reversal only once it exceeds `hyst`. */
export function descent(z: number[], hyst: number): number {
  if (z.length < 2) return 0;
  let total = 0;
  let dir = 0;
  let start = z[0];
  let ext = z[0];
  let hi = z[0];
  let lo = z[0];
  for (const v of z) {
    if (dir === 0) {
      hi = Math.max(hi, v);
      lo = Math.min(lo, v);
      if (hi - v >= hyst) {
        dir = -1;
        start = hi;
        ext = v;
      } else if (v - lo >= hyst) {
        dir = 1;
        start = lo;
        ext = v;
      }
    } else if (dir === 1) {
      if (v >= ext) ext = v;
      else if (ext - v >= hyst) {
        start = ext;
        dir = -1;
        ext = v;
      }
    } else if (v <= ext) ext = v;
    else if (v - ext >= hyst) {
      total += start - ext;
      start = ext;
      dir = 1;
      ext = v;
    }
  }
  if (dir === -1) total += start - ext;
  return total;
}
