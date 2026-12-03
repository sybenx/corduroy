import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';

const root = join(import.meta.dirname, '..');
const boundary = join(root, 'examples', 'test-boundary.geojson');
let dataDir: string;

function cli(...args: string[]): string {
  return execFileSync(process.execPath, ['--import', 'tsx', join(root, 'src', 'cli.ts'), ...args], {
    env: { ...process.env, DATA_DIR: dataDir },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

beforeAll(() => { dataDir = mkdtempSync(join(tmpdir(), 'corduroy-cli-')); });
afterAll(() => { rmSync(dataDir, { recursive: true, force: true }); });

describe('admin CLI', { timeout: 30_000 }, () => {
  it('creates and lists groups, resorts and trips', async () => {
    expect(cli('group', 'create', '--name', 'Family', '--code', 'secret words')).toMatch(/created/);
    expect(cli('group', 'list')).toMatch(/Family\s+\(default\)/);
    const created = cli('resort', 'create', '--name', 'Example Peak', '--boundary', boundary, '--timezone', 'America/Denver', '--lifts-close', '16:00', '--buffer-m', '150');
    const resortId = /resort (\S+)/.exec(created)![1];
    expect(existsSync(join(dataDir, 'packages', resortId, 'boundary.geojson'))).toBe(true);
    expect(JSON.parse(readFileSync(join(dataDir, 'packages', resortId, 'runs.geojson'), 'utf8'))).toEqual({ type: 'FeatureCollection', features: [] });
    const manifest = JSON.parse(readFileSync(join(dataDir, 'packages', resortId, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ name: 'Example Peak', timezone: 'America/Denver', lifts_close: '16:00', buffer_m: 150 });
    expect(cli('trip', 'create', '--group', 'Family', '--resort', 'Example Peak', '--start', '2026-12-07', '--end', '2026-12-12')).toMatch(/2026-12-07 to 2026-12-12/);
    expect(cli('trip', 'list')).toMatch(/Family\s+Example Peak\s+2026-12-07\.\.2026-12-12/);
    // Same rules as the app: no overlap, at most 60 days.
    expect(() => cli('trip', 'create', '--group', 'Family', '--resort', 'Example Peak', '--start', '2026-12-10', '--end', '2026-12-14')).toThrow(/overlap the trip to Example Peak, Dec 7 to 12, 2026/);
    expect(() => cli('trip', 'create', '--group', 'Family', '--resort', 'Example Peak', '--start', '2027-01-01', '--end', '2027-04-01')).toThrow(/at most 60 days/);
    expect(cli('group', 'tunables', '--group', 'Family', '--set', 'live_interval_s=30')).toMatch(/"live_interval_s": 30/);
    const tun = cli('group', 'tunables', '--group', 'Family', '--set', 'paused_stale_after_s=600', '--set', 'record_max_accuracy_m=80');
    expect(tun).toMatch(/"paused_stale_after_s": 600/);
    expect(tun).toMatch(/"record_max_accuracy_m": 80/);
    expect(tun).toMatch(/"watchdog_s": 600/);

    const db = openDb(join(dataDir, 'corduroy.db'));
    const store = new Store(db);
    const g = store.listGroups()[0];
    expect((await store.groupByCode('Secret Words '))?.id).toBe(g.id);
    expect(g.code_hash).not.toContain('secret');
    expect(store.tunables(g).live_interval_s).toBe(30);
    db.close();
  });

  it('imports a pipeline package folder, keeping the resort id on re-import', () => {
    const src = mkdtempSync(join(tmpdir(), 'corduroy-pkg-'));
    try {
      cpSync(boundary, join(src, 'boundary.geojson'));
      writeFileSync(join(src, 'runs.geojson'), JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: { osm_id: 'w1', name: 'Easy Street', difficulty: 'easy' }, geometry: { type: 'LineString', coordinates: [[-30, 45], [-30.001, 44.999]] } }] }));
      writeFileSync(join(src, 'terrain.pmtiles'), 'PMTiles');
      writeFileSync(join(src, 'manifest.json'), JSON.stringify({ name: 'Imported Peak', timezone: 'America/Denver', lifts_close: '15:30', buffer_m: 100, version: 'v42', attribution: ['© OpenStreetMap contributors'] }));
      const out = cli('resort', 'import', '--dir', src);
      const id = /resort (\S+)/.exec(out)![1];
      expect(out).toMatch(/package v42/);
      expect(existsSync(join(dataDir, 'packages', id, 'terrain.pmtiles'))).toBe(true);
      expect(existsSync(join(dataDir, 'packages', id, 'lifts.geojson'))).toBe(true);
      writeFileSync(join(src, 'manifest.json'), JSON.stringify({ name: 'Imported Peak', timezone: 'America/Denver', lifts_close: '15:30', version: 'v43' }));
      expect(cli('resort', 'import', '--dir', src, '--id', id)).toContain(`resort ${id}`);
      expect(cli('resort', 'list')).toMatch(/Imported Peak.*package v43/);
    } finally {
      rmSync(src, { recursive: true, force: true });
    }
  });

  it('removes a trip with its data, keeping its messages', () => {
    const db = openDb(join(dataDir, 'corduroy.db'));
    const store = new Store(db);
    const g = store.listGroups()[0];
    const r = store.listResorts()[0];
    const trip = store.createTrip(g.id, r.id, '2027-02-01', '2027-02-02');
    db.prepare('INSERT INTO points (rider_id, src, t, trip_id, day, lat, lon, seq) VALUES (?, 0, ?, ?, ?, 0, 0, 1)').run('x', 1, trip.id, '2027-02-01');
    db.prepare('INSERT INTO trip_days (trip_id, day) VALUES (?, ?)').run(trip.id, '2027-02-01');
    db.prepare('INSERT INTO messages (id, rider_id, group_id, trip_id, day, t, text, seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 2, ?)').run('m-remove', 'x', g.id, trip.id, '2027-02-01', 2, 'hi', 1);
    db.close();
    expect(cli('trip', 'remove', '--id', trip.id)).toMatch(/removed: points 1.*messages_unfiled 1.*trips 1/);
    const db2 = openDb(join(dataDir, 'corduroy.db'));
    expect(db2.prepare('SELECT COUNT(*) AS n FROM points WHERE trip_id = ?').get(trip.id)).toEqual({ n: 0 });
    expect(db2.prepare('SELECT trip_id FROM messages WHERE id = ?').get('m-remove')).toEqual({ trip_id: null });
    db2.close();
    expect(() => cli('trip', 'remove', '--id', trip.id)).toThrow(/no trip/);
    // Repair trips may share dates with a trip at another resort.
    expect(cli('trip', 'create', '--group', 'Family', '--resort', 'Imported Peak', '--start', '2026-12-08', '--end', '2026-12-09')).toMatch(/Imported Peak/);
  });

  it('sets and clears a resort status page', () => {
    const id = /^(\S+)\s+Example Peak/m.exec(cli('resort', 'list'))![1];
    expect(cli('resort', 'set-status-url', '--id', id, '--url', 'https://example.com/lifts')).toMatch(/status page: https:\/\/example.com\/lifts/);
    expect(() => cli('resort', 'set-status-url', '--id', id, '--url', 'http://example.com/lifts')).toThrow(/https/);
    expect(cli('resort', 'set-status-url', '--id', id, '--url', 'none')).toMatch(/\(none\)/);
  });

  it('writes a backup and removes a resort with its trips', () => {
    expect(cli('backup', 'now')).toMatch(/backup written to .*backups\/\d{4}-\d{2}-\d{2}/);
    const resorts = cli('resort', 'list');
    const id = /^(\S+)\s+Imported Peak/m.exec(resorts)![1];
    expect(cli('resort', 'remove', '--id', id)).toMatch(/removed with 1 trip/);
    expect(cli('resort', 'list')).not.toMatch(/Imported Peak/);
    expect(existsSync(join(dataDir, 'packages', id))).toBe(false);
  });

  it('explains bad input', () => {
    expect(() => cli('trip', 'create', '--group', 'Nope', '--resort', 'x', '--start', '2026-01-01', '--end', '2026-01-02')).toThrow(/no group/);
    expect(() => cli('resort', 'create', '--name', 'X', '--boundary', boundary, '--timezone', 'Mars/Base', '--lifts-close', '16:00')).toThrow(/unknown timezone/);
  });
});
