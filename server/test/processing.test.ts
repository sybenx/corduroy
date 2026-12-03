import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcPoint } from '../src/processing/index.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { join, ndjson, setup, track, type T } from './helpers.js';

// Stand-in for the real module: hides every second phone fix, corrects
// altitude, returns one run and stats. Also throws on request.
const calls: Array<{ points: number; events: number; hasFeatures: boolean }> = [];
let fail = false;
vi.mock('../src/processing/index.js', () => ({
  processRiderDay: (points: ProcPoint[], events: unknown[], features: unknown) => {
    calls.push({ points: points.length, events: events.length, hasFeatures: !!features });
    if (fail) throw new Error('boom');
    const sorted = [...points].sort((a, b) => a.t - b.t);
    const merged = sorted.filter((_, i) => i % 2 === 0).map((p) => ({ ...p, alt: (p.alt ?? 0) + 10 }));
    return {
      merged,
      segments: [{ type: 'run', start: sorted[0].t, end: sorted[sorted.length - 1].t, osm_id: 'w1', name: 'Easy Street', difficulty: 'easy', vertical_m: 40, distance_m: 300, top_speed_mps: 12 }],
      stats: { vertical_m: 40, distance_m: 300, top_speed_mps: 12, run_count: 1, named_runs: ['Easy Street'], biggest_air_ms: 700 },
    };
  },
}));

let t: T;
beforeEach(async () => { t = await setup(); calls.length = 0; fail = false; });
afterEach(async () => { await t.close(); });

describe('processing results', () => {
  it('stores segments and stats, serves the merged track, and survives a failing module', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const pts = track(6);
    await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(pts), headers: { ...a.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
    await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [{ id: randomUUID(), t: pts[2].t, type: 'jump', airtime_ms: 700 }] } });
    const url = `/api/trips/${t.trip.id}/days/${t.today}`;
    const before = (await t.app.inject(url)).json();
    t.ctx.processor.flush();
    expect(calls).toEqual([{ points: 6, events: 1, hasFeatures: true }]);

    const day = (await t.app.inject(url)).json();
    expect(day.tracks[0].t).toEqual([pts[0].t, pts[2].t, pts[4].t]);
    expect(day.tracks[0].alt).toEqual([pts[0].alt + 10, pts[2].alt + 10, pts[4].alt + 10]);
    expect(day.segments).toEqual([{ rider_id: a.rider.id, type: 'run', start: pts[0].t, end: pts[5].t, osm_id: 'w1', name: 'Easy Street', difficulty: 'easy', vertical_m: 40, distance_m: 300, top_speed_mps: 12 }]);
    expect(day.stats).toEqual([{ rider_id: a.rider.id, vertical_m: 40, distance_m: 300, top_speed_mps: 12, run_count: 1, named_runs: ['Easy Street'], biggest_air_ms: 700, on_snow_ms: pts[5].t - pts[0].t }]);
    expect(day.processed_until).toBe(pts[5].t);

    // A top-up from before processing carries the re-valued fixes, segments and stats.
    const top = (await t.app.inject(`${url}?since=${before.cursor}`)).json();
    expect(top.tracks[0].t).toEqual([pts[0].t, pts[2].t, pts[4].t]);
    expect(top.segments).toHaveLength(1);
    expect(top.stats).toHaveLength(1);

    // A module fault leaves ingest and the last results in place.
    fail = true;
    const res = await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(track(2, Date.now() - 1000)), headers: { ...a.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
    expect(res.json().accepted).toBe(2);
    t.ctx.processor.flush();
    const after = (await t.app.inject(url)).json();
    expect(after.segments).toHaveLength(1);
    expect(after.tracks[0].t).toHaveLength(5);
  });
});
