// Edge cases, contract shape, determinism and speed.
import { describe, expect, it } from 'vitest';
import { baroAltitude } from '../../src/processing/altitude.js';
import { despike, sanitize, type CleanStats } from '../../src/processing/clean.js';
import { explainRiderDay, processRiderDay, type ProcPoint, type ProcResult, type ResortFeatures } from '../../src/processing/index.js';
import { topSpeed } from '../../src/processing/stats.js';
import { Rng } from './synth/rider.js';
import { marathonDay, phoneInLodge, scenarios } from './synth/scenarios.js';
import { featureCollections, toLatLon } from './synth/world.js';

const all = scenarios();
const byName = (n: string) => all.find((s) => s.name === n)!;
const stats = (): CleanStats => ({ input: 0, invalid: 0, inaccurate: 0, duplicates: 0, spikes: 0, covered: 0 });
const T0 = Date.UTC(2026, 11, 8, 16, 0, 0);

function checkShape(r: ProcResult): void {
  for (const s of r.segments) {
    expect(['run', 'lift', 'idle']).toContain(s.type);
    for (const v of [s.start, s.end, s.vertical_m, s.distance_m, s.top_speed_mps]) expect(Number.isFinite(v)).toBe(true);
    expect(s.vertical_m).toBeGreaterThanOrEqual(0);
    expect(s.distance_m).toBeGreaterThanOrEqual(0);
    expect(s.top_speed_mps).toBeGreaterThanOrEqual(0);
    for (const v of [s.osm_id, s.name, s.difficulty]) expect(v === null || typeof v === 'string').toBe(true);
  }
  const st = r.stats;
  for (const v of [st.vertical_m, st.distance_m, st.top_speed_mps, st.run_count]) expect(Number.isFinite(v)).toBe(true);
  expect(Number.isInteger(st.run_count)).toBe(true);
  expect(st.biggest_air_ms === null || Number.isInteger(st.biggest_air_ms)).toBe(true);
  expect(st.run_count).toBe(r.segments.filter((s) => s.type === 'run').length);
}

describe('odd input', () => {
  it('handles no points', () => {
    const r = processRiderDay([], [], null);
    expect(r).toEqual({ merged: [], segments: [], stats: { vertical_m: 0, distance_m: 0, top_speed_mps: 0, run_count: 0, named_runs: [], biggest_air_ms: null } });
  });

  it('handles one point and two points', () => {
    const p: ProcPoint = { t: T0, lat: 39.5, lon: -106.1, src: 'phone', alt: 2500 };
    const one = processRiderDay([p], [], null);
    expect(one.merged).toHaveLength(1);
    expect(one.segments).toEqual([]);
    const two = processRiderDay([p, { ...p, t: T0 + 1000 }], [], null);
    expect(two.segments).toHaveLength(1);
    expect(two.segments[0].type).toBe('idle');
    checkShape(two);
  });

  it('drops invalid fixes and values without throwing', () => {
    const good: ProcPoint = { t: T0, lat: 39.5, lon: -106.1, src: 'phone' };
    const bad = [
      { ...good, t: NaN },
      { ...good, lat: 91 },
      { ...good, lon: 200 },
      { ...good, lat: 0, lon: 0 },
      { ...good, t: -5 },
      { ...good, lat: Infinity },
      null,
      undefined,
      { ...good, t: T0 + 3000, acc: 500 },
    ] as unknown as ProcPoint[];
    const odd: ProcPoint[] = [
      { ...good, t: T0 + 1000, alt: 1e6, p: -5, spd: -1, acc: 0 },
      { ...good, t: T0 + 2000, alt: Number.NaN, spd: 900 },
      { ...good, t: T0 + 4000, src: 'satellite' as never },
    ];
    const r = processRiderDay([good, ...bad, ...odd], [{ t: NaN, type: 'jump', airtime_ms: 500 }, null as never], { runs: null, lifts: undefined } as unknown as ResortFeatures);
    expect(r.merged.map((m) => m.t)).toEqual([T0, T0 + 1000, T0 + 2000, T0 + 4000]);
    expect(r.merged[1].alt).toBeUndefined();
    checkShape(r);
  });

  it('keeps one of two fixes with the same source and time, the more accurate', () => {
    const s = stats();
    const { fixes } = sanitize(
      [
        { t: T0, lat: 39.5, lon: -106.1, src: 'phone', acc: 20 },
        { t: T0, lat: 39.5001, lon: -106.1, src: 'phone', acc: 5 },
        { t: T0, lat: 39.5, lon: -106.1, src: 'garmin' },
      ],
      s,
    );
    expect(fixes).toHaveLength(2);
    expect(fixes.find((f) => f.src === 'phone')!.acc).toBe(5);
    expect(s.duplicates).toBe(1);
  });

  it('keeps a phone left tracking on a lodge table all day idle (review fix 1)', () => {
    for (const [tag, o] of [
      ['GPS altitude only', {}],
      ['steady barometer', { baro: true }],
      ['11 m wander', { noise: 0.5 }],
      ['44 m wander', { noise: 2 }],
    ] as const) {
      const sc = phoneInLodge(o);
      expect(sc.points.length, tag).toBeGreaterThan(25_000);
      const r = processRiderDay(sc.points, sc.events, sc.features);
      expect(r.segments.map((s) => s.type), tag).toEqual(['idle']);
      expect(r.stats.run_count, tag).toBe(0);
      expect(r.stats.distance_m, tag).toBe(0);
      expect(r.segments[0].distance_m, tag).toBeLessThan(200);
    }
  });

  it('handles a whole day spent indoors as one idle stretch', () => {
    const rng = new Rng(3);
    const pts: ProcPoint[] = [];
    for (let i = 0; i < 4 * 3600; i++) {
      const [lat, lon] = toLatLon(20 * rng.normal(), 20 * rng.normal());
      pts.push({ t: T0 + i * 1000, lat, lon, src: 'phone', acc: 30, alt: 2500 + 10 * rng.normal(), spd: Math.abs(rng.normal()) });
    }
    const r = processRiderDay(pts, [], featureCollections());
    expect(r.segments.map((s) => s.type)).toEqual(['idle']);
    expect(r.stats.run_count).toBe(0);
  });
});

describe('determinism', () => {
  it('gives the same answer twice and for any input order', () => {
    const sc = byName('full-day');
    const a = processRiderDay(sc.points, sc.events, sc.features);
    const b = processRiderDay(sc.points, sc.events, sc.features);
    expect(b).toEqual(a);
    const rng = new Rng(11);
    const shuffled = [...sc.points];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rng.next() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    expect(processRiderDay(shuffled, [...sc.events].reverse(), sc.features)).toEqual(a);
  });

  it('does not modify its input', () => {
    const sc = byName('chairlift');
    const before = JSON.stringify([sc.points, sc.events, sc.features]);
    processRiderDay(sc.points, sc.events, sc.features);
    expect(JSON.stringify([sc.points, sc.events, sc.features])).toBe(before);
  });
});

describe('merged track', () => {
  it('only holds input fixes, by source and time, sorted', () => {
    const sc = byName('garmin-overlay');
    const r = processRiderDay(sc.points, sc.events, sc.features);
    const keys = new Set(sc.points.map((p) => `${p.src}|${p.t}`));
    for (let i = 0; i < r.merged.length; i++) {
      expect(keys.has(`${r.merged[i].src}|${r.merged[i].t}`)).toBe(true);
      if (i) expect(r.merged[i].t).toBeGreaterThan(r.merged[i - 1].t);
    }
    checkShape(r);
  });

  it('prefers Garmin where it overlaps the phone and fills the rest from the phone', () => {
    const sc = byName('garmin-overlay');
    const r = processRiderDay(sc.points, sc.events, sc.features);
    const g = sc.points.filter((p) => p.src === 'garmin').map((p) => p.t);
    const g0 = Math.min(...g);
    const g1 = Math.max(...g);
    const inside = r.merged.filter((m) => m.t >= g0 && m.t <= g1);
    expect(inside.every((m) => m.src === 'garmin')).toBe(true);
    expect(r.merged.some((m) => m.src === 'phone' && m.t < g0)).toBe(true);
    expect(r.merged.some((m) => m.src === 'phone' && m.t > g1)).toBe(true);
    // Altitudes lined up: no step where the source changes.
    for (let i = 1; i < r.merged.length; i++) {
      const a = r.merged[i - 1];
      const b = r.merged[i];
      if (a.src !== b.src && b.t - a.t < 5000) expect(Math.abs(b.alt! - a.alt!)).toBeLessThan(6);
    }
  });

  it('carries a best altitude that follows the true one, barometer-calibrated through the weather', () => {
    for (const name of ['chairlift', 'lunch', 'full-day', 'no-baro']) {
      const sc = byName(name);
      const r = processRiderDay(sc.points, sc.events, sc.features);
      const truth = new Map(sc.track.map((s) => [s.t, s.z]));
      const err = r.merged.filter((m) => truth.has(m.t)).map((m) => m.alt! - truth.get(m.t)!);
      err.sort((a, b) => a - b);
      const spread = err[Math.floor(0.95 * err.length)] - err[Math.floor(0.05 * err.length)];
      // A barometer keeps the shape to a few meters all day (the offset is the GPS datum);
      // GPS altitude alone wanders by tens of meters.
      expect(spread, name).toBeLessThan(name === 'no-baro' ? 40 : 12);
    }
  });

  it('keeps no fix far from where the rider really was', () => {
    for (const name of ['bad-fixes', 'chairlift', 'coarse-pings', 'garmin-overlay']) {
      const sc = byName(name);
      const r = processRiderDay(sc.points, sc.events, sc.features);
      const truth = new Map(sc.track.map((s) => [s.t, s]));
      let worst = 0;
      for (const m of r.merged) {
        const s = truth.get(m.t)!;
        const [lat, lon] = toLatLon(s.x, s.y);
        const d = Math.hypot((m.lat - lat) * 111_195, (m.lon - lon) * 111_195 * Math.cos((lat * Math.PI) / 180));
        worst = Math.max(worst, d / Math.max(60, 4 * (m.acc ?? 5)));
      }
      expect(worst, name).toBeLessThan(1);
    }
    expect(explainRiderDay(byName('bad-fixes').points, [], null).clean.spikes).toBeGreaterThan(50);
  });
});

describe('features', () => {
  it('reads OSM-shaped properties in their common variants', () => {
    const fc = featureCollections();
    const runs = fc.runs.features.map((f, i) => {
      const p = { ...(f.properties as Record<string, unknown>) };
      if (i % 3 === 0) {
        // Exported with the osmium id on the feature, and difficulty without the prefix.
        delete p.osm_id;
        p.difficulty = p['piste:difficulty'];
        delete p['piste:difficulty'];
        return { ...f, id: (f.properties as Record<string, unknown>).osm_id as string, properties: p };
      }
      if (i % 3 === 1 && p.name) {
        p['piste:name'] = p.name;
        p.name = 'Some Road';
      }
      return { ...f, properties: p };
    });
    const junk: GeoJSON.Feature[] = [
      { type: 'Feature', properties: { name: 'Broken' }, geometry: null as unknown as GeoJSON.Geometry },
      { type: 'Feature', properties: { name: 'Empty' }, geometry: { type: 'LineString', coordinates: [] } },
      { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [-106.1, 39.5] } },
    ];
    const lifts: GeoJSON.Feature[] = fc.lifts.features.map((f) => ({ ...f, geometry: f.geometry.type === 'LineString' ? { type: 'MultiLineString' as const, coordinates: [f.geometry.coordinates] } : f.geometry }));
    lifts.push({ type: 'Feature', properties: { aerialway: 'zip_line', name: 'Zipper' }, geometry: { type: 'LineString', coordinates: [[-106.1, 39.5], [-106.11, 39.51]] } });
    const features: ResortFeatures = { runs: { type: 'FeatureCollection', features: [...runs, ...junk] }, lifts: { type: 'FeatureCollection', features: [...lifts, ...junk] } };
    const sc = byName('cat-track');
    const r = processRiderDay(sc.points, sc.events, features);
    const run = r.segments.find((s) => s.type === 'run')!;
    expect(run.name).toBe('Big Dipper');
    expect(run.osm_id).toBe('way/1001');
    expect(run.difficulty).toBe('intermediate');
    expect(r.segments.find((s) => s.type === 'lift')!.name).toBe('Eagle Express');
    const sc2 = byName('chairlift');
    const r2 = processRiderDay(sc2.points, sc2.events, features);
    // Juniper (index 2) had its name moved to piste:name and a road name put in name.
    expect(r2.stats.named_runs).toEqual(['Juniper']);
  });

  it('copes with lifts drawn top to bottom', () => {
    const fc = featureCollections();
    const flipped: ResortFeatures = {
      runs: fc.runs,
      lifts: {
        type: 'FeatureCollection',
        features: fc.lifts.features.map((f) => (f.geometry.type === 'LineString' ? { ...f, geometry: { ...f.geometry, coordinates: [...f.geometry.coordinates].reverse() } } : f)),
      },
    };
    for (const name of ['chairlift', 'download', 'mid-station', 'magic-carpet', 'owntracks']) {
      const sc = byName(name);
      const want = processRiderDay(sc.points, sc.events, sc.features).segments.map((s) => `${s.type} ${s.name}`);
      const got = processRiderDay(sc.points, sc.events, flipped).segments.map((s) => `${s.type} ${s.name}`);
      expect(got, name).toEqual(want);
    }
  });

  it('keeps one ride when a gondola is mapped as two ways meeting at its mid-station', () => {
    const fc = featureCollections();
    const split: GeoJSON.Feature[] = [];
    for (const f of fc.lifts.features) {
      const p = f.properties as Record<string, unknown>;
      if (p.name !== 'Gondola One' || f.geometry.type !== 'LineString') {
        split.push(f);
        continue;
      }
      const c = f.geometry.coordinates;
      split.push({ ...f, properties: { ...p, osm_id: 'way/2001', name: 'Gondola One' }, geometry: { type: 'LineString', coordinates: c.slice(0, 2) } });
      split.push({ ...f, properties: { ...p, osm_id: 'way/2101', name: 'Gondola One' }, geometry: { type: 'LineString', coordinates: c.slice(1) } });
    }
    const features: ResortFeatures = { runs: fc.runs, lifts: { type: 'FeatureCollection', features: split } };
    for (const name of ['gondola', 'download', 'mid-station', 'full-day']) {
      const sc = byName(name);
      const want = processRiderDay(sc.points, sc.events, sc.features).segments.map((s) => `${s.type} ${s.name}`);
      const got = processRiderDay(sc.points, sc.events, features).segments.map((s) => `${s.type} ${s.name}`);
      expect(got, name).toEqual(want);
    }
  });

  it('splits the same with an empty package as with none, just without names', () => {
    const sc = byName('chairlift');
    const empty: ResortFeatures = { runs: { type: 'FeatureCollection', features: [] }, lifts: { type: 'FeatureCollection', features: [] } };
    const a = processRiderDay(sc.points, sc.events, empty);
    const b = processRiderDay(sc.points, sc.events, null);
    expect(a).toEqual(b);
    expect(a.segments.every((s) => s.name === null && s.osm_id === null)).toBe(true);
    expect(a.segments.map((s) => s.type)).toEqual(processRiderDay(sc.points, sc.events, sc.features).segments.map((s) => s.type));
  });
});

describe('stats', () => {
  it('lists named runs once each, in the order first skied', () => {
    const sc = byName('full-day');
    const r = processRiderDay(sc.points, sc.events, sc.features);
    expect(r.stats.named_runs).toEqual(['Big Dipper', 'Sunrise Bowl', 'Lift Line', 'Ptarmigan', 'Lower Main', 'Cornice', 'Juniper']);
    expect(r.stats.vertical_m).toBeCloseTo(r.segments.filter((s) => s.type === 'run').reduce((a, s) => a + s.vertical_m, 0), 0);
  });

  it('gives null air with no jumps, and ignores jumps outside runs', () => {
    const sc = byName('gondola');
    expect(processRiderDay(sc.points, [], sc.features).stats.biggest_air_ms).toBeNull();
    const lift = processRiderDay(sc.points, [], sc.features).segments.find((s) => s.type === 'lift')!;
    expect(processRiderDay(sc.points, [{ t: (lift.start + lift.end) / 2, type: 'jump', airtime_ms: 900 }], sc.features).stats.biggest_air_ms).toBeNull();
  });

  it('measures top speed through a Doppler glitch and a position spike', () => {
    const s = stats();
    const pts: ProcPoint[] = [];
    for (let i = 0; i < 60; i++) {
      const v = 10 + 5 * Math.sin(i / 10); // up to 15 m/s
      const [lat, lon] = toLatLon(0, 10 * i + 50 * (1 - Math.cos(i / 10)));
      pts.push({ t: T0 + i * 1000, lat, lon, src: 'phone', acc: 4, spd: i === 30 ? 55 : v });
    }
    const { fixes } = sanitize(pts, s);
    const top = topSpeed(despike(fixes, s), 0, fixes.length - 1);
    expect(top).toBeGreaterThan(13);
    expect(top).toBeLessThan(16);
  });

  it('converts pressure to altitude', () => {
    expect(baroAltitude(1013.25)).toBeCloseTo(0, 5);
    expect(baroAltitude(700)).toBeGreaterThan(3000);
    expect(baroAltitude(700)).toBeLessThan(3050);
  });
});

describe('data arriving in stages', () => {
  it('splits the coarse live pings the same way as the detailed batch that replaces them', () => {
    const coarse = byName('coarse-pings');
    const detailed = byName('chairlift');
    const types = (sc: typeof coarse) => processRiderDay(sc.points, sc.events, sc.features).segments.filter((s) => s.type !== 'idle').map((s) => `${s.type} ${s.name}`);
    expect(types(coarse)).toEqual(types(detailed));
  });
});

describe('speed', () => {
  it('processes a 30k-fix day well under a second', () => {
    const sc = marathonDay();
    expect(sc.points.length).toBeGreaterThan(29_000);
    processRiderDay(sc.points, sc.events, sc.features); // warm up the JIT
    const t0 = performance.now();
    const r = processRiderDay(sc.points, sc.events, sc.features);
    const ms = performance.now() - t0;
    console.log(`${sc.points.length} fixes, ${r.segments.length} segments, ${r.stats.run_count} runs in ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(1000);
    expect(r.stats.run_count).toBe(sc.truthStats.runs);
  });
});
