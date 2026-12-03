import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pjoin } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StreamEvent } from '../src/contract.js';
import { openDb } from '../src/db.js';
import { matchStatus, NameMatcher, type ResortStatusIn } from '../src/status.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { join, setup, type T } from './helpers.js';

const fixture = (f: string) => JSON.parse(readFileSync(pjoin(import.meta.dirname, 'fixtures', f), 'utf8'));

interface Feed {
  Date: string;
  Lifts: Array<{ Name: string; Status: number; Mountain?: string }>;
  GroomingAreas: Array<{ Name: string; Trails: Array<{ Name: string; IsOpen: boolean; IsGroomed: boolean; Difficulty: number }> }>;
}

/** Vail Resorts' FR.TerrainStatusFeed in the contract's shape (what the app does on the page). */
function fromVailFeed(feed: Feed): ResortStatusIn {
  const liftStatus = ['closed', 'open', 'hold', 'scheduled', 'unknown'] as const;
  const difficulty = { 1: 'green', 2: 'blue', 3: 'black', 4: 'double_black', 5: 'park' } as Record<number, ResortStatusIn['runs'][number]['difficulty']>;
  return {
    source_time: Number(/\d+/.exec(feed.Date)![0]),
    lifts: feed.Lifts.map((l) => ({ name: l.Name, status: liftStatus[l.Status] ?? 'unknown', ...(l.Mountain ? { area: l.Mountain } : {}) })),
    runs: feed.GroomingAreas.flatMap((g) => g.Trails.map((t) => ({ name: t.Name, open: t.IsOpen, groomed: t.IsGroomed, difficulty: difficulty[t.Difficulty] ?? 'unknown', area: g.Name }))),
  };
}

function osmFeatures(): { runs: GeoJSON.FeatureCollection; lifts: GeoJSON.FeatureCollection } {
  const names = fixture('vail-osm-names.json') as { runs: Array<[string, string]>; lifts: Array<[string, string]> };
  const fc = (list: Array<[string, string]>): GeoJSON.FeatureCollection => ({
    type: 'FeatureCollection',
    features: list.map(([osm_id, name]) => ({ type: 'Feature', properties: { osm_id, name }, geometry: null as unknown as GeoJSON.Geometry })),
  });
  return { runs: fc(names.runs), lifts: fc(names.lifts) };
}

describe('matching Vail\'s status page to the map', () => {
  const input = fromVailFeed(fixture('vail-status-feed.json'));
  const features = osmFeatures();
  const m = matchStatus(input, features);
  const nameOf = new Map([...features.runs.features, ...features.lifts.features].map((f) => [f.properties!.osm_id as string, f.properties!.name as string]));
  const names = (entry: { osm_ids: string[] }) => [...new Set(entry.osm_ids.map((id) => nameOf.get(id)))].sort();
  const run = (n: string) => m.runs.find((r) => r.name === n)!;
  const lift = (n: string) => m.lifts.find((r) => r.name === n)!;

  it('matches most lifts and runs of the real page', () => {
    expect(input.lifts).toHaveLength(34);
    expect(input.runs).toHaveLength(277);
    expect(m.lifts.filter((l) => l.osm_ids.length)).toHaveLength(28);
    expect(m.runs.filter((r) => r.osm_ids.length)).toHaveLength(239);
  });

  it('ignores lift numbers, kind words, accents and punctuation', () => {
    expect(names(lift("Earl's Express #38"))).toEqual(["Earl's Express Lift"]);
    expect(names(lift('Mountaintop Express #4'))).toEqual(['Mountain Top Express Lift']);
    expect(names(lift('Eagle Bahn Gondola #19'))).toEqual(['Eagle Bahn Gondola']);
    expect(names(lift('Golden Peak T-Bar'))).toEqual(['Golden Peak']);
    expect(lift("Earl's Express #38")).toMatchObject({ status: 'closed', area: 'Blue Sky Basin' });
    expect(names(run("Cady's Café"))).toEqual(["Cady's Cafe"]);
    expect(names(run('Choker Cutoff'))).toEqual(['Choker Cut Off']);
    expect(names(run('Dragons Teeth'))).toEqual(["Dragon's Teeth"]);
  });

  it('maps a segment to that segment or the whole run, never to a sibling', () => {
    expect(names(run('Avanti - Lower'))).toEqual(['Avanti - Lower']);
    expect(names(run('Avanti - Upper'))).toEqual(['Avanti']);
    expect(names(run('Lionsway - Lower'))).toEqual(["Lower Lion's Way"]);
    expect(names(run('Bwana - Middle'))).toEqual(['Bwana']);
    expect(run('Silk Road - West').osm_ids).toEqual([]); // only "Silk Road - East" is mapped
    expect(run('Brisk Walk').osm_ids).toEqual([]); // kept, just not on the map
  });

  it('collects every way of a run', () => {
    const m2 = new NameMatcher([
      { osm_id: 'way/1', name: 'Riva Ridge - Upper' }, { osm_id: 'way/2', name: 'Riva Ridge - Lower' }, { osm_id: 'way/3', name: 'Riva Ridge - Lower' },
    ]);
    expect(m2.match('Riva Ridge').sort()).toEqual(['way/1', 'way/2', 'way/3']);
    expect(m2.match('Riva Ridge - Lower').sort()).toEqual(['way/2', 'way/3']);
  });
});

describe('resort status endpoints', () => {
  let t: T;
  beforeEach(async () => { t = await setup(); });
  afterEach(async () => { await t.close(); });

  const body = (source_time: number, open = true): ResortStatusIn => ({
    source_time, source_url: 'https://example.com/status',
    lifts: [{ name: 'Summit Express #1', status: open ? 'open' : 'closed' }],
    runs: [{ name: 'Easy Street', open, groomed: true, difficulty: 'green' }],
  });

  it('lets organizers set the status page, https only', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
    const url = `/api/resorts/${t.resort.id}`;
    expect((await t.app.inject({ method: 'PATCH', url, headers: b.auth, payload: { status_url: 'https://example.com/status' } })).statusCode).toBe(403);
    expect((await t.app.inject({ method: 'PATCH', url, headers: a.auth, payload: { status_url: 'http://example.com/status' } })).statusCode).toBe(422);
    let res = await t.app.inject({ method: 'PATCH', url, headers: a.auth, payload: { status_url: 'https://example.com/status' } });
    expect(res.json()).toMatchObject({ id: t.resort.id, status_url: 'https://example.com/status' });
    expect((await t.app.inject('/api/resorts')).json().resorts[0].status_url).toBe('https://example.com/status');
    res = await t.app.inject({ method: 'PATCH', url, headers: a.auth, payload: { status_url: null } });
    expect(res.json().status_url).toBeUndefined();
  });

  it('keeps the newest shared status, matched to the map, and tells open maps', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const statusUrl = `/api/resorts/${t.resort.id}/status`;
    expect((await t.app.inject(statusUrl)).statusCode).toBe(404);
    const frames: StreamEvent[] = [];
    const res0 = { writableEnded: false, write: (s: string) => { const d = s.split('\n').find((l) => l.startsWith('data: ')); if (d) frames.push(JSON.parse(d.slice(6))); return true; }, end: () => {} };
    t.ctx.hub.add({ res: res0 as never, groupId: t.group.id, riderId: null });

    expect((await t.app.inject({ method: 'POST', url: statusUrl, payload: body(Date.now()) })).statusCode).toBe(401);
    const now = Date.now() - 60_000;
    let res = await t.app.inject({ method: 'POST', url: statusUrl, headers: a.auth, payload: body(now) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ resort_id: t.resort.id, source_time: now, shared_by: a.rider.id, lifts: [{ name: 'Summit Express #1', status: 'open', osm_ids: [] }], runs: [{ name: 'Easy Street', open: true, osm_ids: [] }] });
    expect(frames).toContainEqual({ type: 'resort_status', resort_id: t.resort.id });

    // An older report is accepted and ignored.
    frames.length = 0;
    res = await t.app.inject({ method: 'POST', url: statusUrl, headers: a.auth, payload: body(now - 3_600_000, false) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ source_time: now, runs: [{ open: true }] });
    expect(frames).toEqual([]);
    expect((await t.app.inject(statusUrl)).json().source_time).toBe(now);

    // Broken clocks and bad bodies.
    expect((await t.app.inject({ method: 'POST', url: statusUrl, headers: a.auth, payload: body(Date.UTC(2019, 0, 1)) })).statusCode).toBe(422);
    expect((await t.app.inject({ method: 'POST', url: statusUrl, headers: a.auth, payload: body(Date.now() + 3 * 86_400_000) })).statusCode).toBe(422);
    expect((await t.app.inject({ method: 'POST', url: statusUrl, headers: a.auth, payload: { source_time: now, lifts: [] } })).statusCode).toBe(422);
    expect((await t.app.inject({ method: 'POST', url: `/api/resorts/${randomUUID()}/status`, headers: a.auth, payload: body(now) })).statusCode).toBe(404);
  });

  it('keeps hidden resorts\' status to organizers', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
    await t.app.inject({ method: 'PATCH', url: `/api/resorts/${t.resort.id}`, headers: a.auth, payload: { hidden: true } });
    const statusUrl = `/api/resorts/${t.resort.id}/status`;
    expect((await t.app.inject({ method: 'POST', url: statusUrl, headers: b.auth, payload: body(Date.now() - 1000) })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'POST', url: statusUrl, headers: a.auth, payload: body(Date.now() - 1000) })).statusCode).toBe(200);
    expect((await t.app.inject(statusUrl)).statusCode).toBe(404);
    expect((await t.app.inject({ url: statusUrl, headers: a.auth })).statusCode).toBe(200);
  });
});

describe('migration', () => {
  it('sets Vail\'s status page', () => {
    const dir = mkdtempSync(pjoin(tmpdir(), 'corduroy-mig8-'));
    try {
      const path = pjoin(dir, 'old.db');
      let db = openDb(path, 7);
      const ins = db.prepare('INSERT INTO resorts (id, name, timezone, lifts_close, buffer_m, boundary, package_version, created_at, updated_at) VALUES (?, ?, ?, ?, 100, ?, ?, 1, 1)');
      ins.run('v', 'Vail', 'America/Denver', '16:00', '{}', 'x');
      ins.run('o', 'Other', 'America/Denver', '16:00', '{}', 'x');
      db.close();
      db = openDb(path);
      expect(db.prepare('SELECT id, status_url FROM resorts ORDER BY id').all()).toEqual([
        { id: 'o', status_url: null },
        { id: 'v', status_url: 'https://www.vail.com/the-mountain/mountain-conditions/terrain-and-lift-status.aspx' },
      ]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
