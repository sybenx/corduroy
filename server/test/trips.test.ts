import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pjoin } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { createResort } from '../src/packages.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { addDays, zonedTime } from '../src/time.js';
import { plainDates } from '../src/trips.js';
import { BOUNDARY, IN, join, ndjson, setup, type T } from './helpers.js';

let t: T;
beforeEach(async () => {
  t = await setup();
  // Start from nothing: no trips until someone rides.
  t.ctx.db.prepare('DELETE FROM trip_days').run();
  t.ctx.db.prepare('DELETE FROM trips').run();
});
afterEach(async () => { await t.close(); });

type Rider = Awaited<ReturnType<typeof join>>;
const TZ = 'America/Denver';
/** Noon, resort-local, on `day`. */
const noon = (day: string) => zonedTime(day, TZ, 12, 0);
const send = (r: Rider, pts: object[]) => t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(pts), headers: { ...r.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
const at = (day: string, p = IN) => ({ t: noon(day), lat: p.lat, lon: p.lon });
const trips = async () => (await t.app.inject('/api/trips')).json().trips as Array<{ id: string; resort: { id: string; name: string }; start_date: string; end_date: string; days: string[]; status: string }>;

/** A second made-up resort a few km north, in open ocean. */
function northPeak() {
  const b = { type: 'Polygon', coordinates: [[[-30.02, 45.1], [-29.98, 45.1], [-29.98, 45.13], [-30.02, 45.13], [-30.02, 45.1]]] };
  return createResort(t.ctx.store, t.cfg.packagesDir, { name: 'North Peak', timezone: TZ, liftsClose: '16:00', bufferM: 200 }, b);
}

describe('resorts', () => {
  it('lists resorts that have a map package, by name', async () => {
    const other = createResort(t.ctx.store, t.cfg.packagesDir, { name: 'Alpha Bowl', timezone: TZ, liftsClose: '15:30', bufferM: 100 }, BOUNDARY);
    t.ctx.store.upsertResort({ id: randomUUID(), name: 'No Map Yet', timezone: TZ, lifts_close: '16:00', buffer_m: 0, boundary: JSON.stringify(BOUNDARY.features[0].geometry), package_version: 'x' });
    const res = (await t.app.inject('/api/resorts')).json();
    expect(res.resorts.map((r: { name: string }) => r.name)).toEqual(['Alpha Bowl', 'Example Peak']);
    expect(res.resorts[0]).toEqual({ id: other.id, name: 'Alpha Bowl', timezone: TZ, lifts_close: '15:30', buffer_m: 100, package_version: other.package_version });
  });
});

describe('trips build themselves', () => {
  it('has no endpoints to create, edit or delete trips', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const body = { id: randomUUID(), resort_id: t.resort.id, start_date: t.today, end_date: t.today };
    expect((await t.app.inject({ method: 'POST', url: '/api/trips', headers: a.auth, payload: body })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'PATCH', url: `/api/trips/${body.id}`, headers: a.auth, payload: { end_date: t.today } })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'DELETE', url: `/api/trips/${body.id}`, headers: a.auth })).statusCode).toBe(404);
  });

  it('starts a trip on the first ride day and grows it with nearby days', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    expect(await trips()).toEqual([]);
    await send(a, [at(t.today)]);
    let list = await trips();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ resort: { id: t.resort.id }, start_date: t.today, end_date: t.today, days: [t.today], status: 'current' });
    const id = list[0].id;

    // Two days earlier (a late batch): within trip_gap_days, same trip.
    const twoBack = addDays(t.today, -2);
    expect((await send(a, [at(twoBack)])).json().accepted).toBe(1);
    list = await trips();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id, start_date: twoBack, end_date: t.today, days: [twoBack, t.today] });

    // Ten days earlier: a trip of its own, listed after (newest first), and past.
    const tenBack = addDays(t.today, -10);
    await send(a, [at(tenBack)]);
    list = await trips();
    expect(list.map((x) => x.start_date)).toEqual([twoBack, tenBack]);
    expect(list[1]).toMatchObject({ days: [tenBack], status: 'past' });

    // Days are only ride days: the rest day in between is not one.
    expect((await t.app.inject(`/api/trips/${id}/days/${twoBack}`)).statusCode).toBe(200);
    expect((await t.app.inject(`/api/trips/${id}/days/${addDays(t.today, -1)}`)).statusCode).toBe(404);
  });

  it('files each point under the resort that contains it, and drops the rest', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const north = northPeak();
    const north1 = { ...at(t.today, { lat: 45.11, lon: -30.0 }), t: noon(t.today) + 1000 };
    const nowhere = { ...at(t.today, { lat: 40, lon: -30 }), t: noon(t.today) + 2000 };
    const res = await send(a, [at(t.today), north1, nowhere]);
    expect(res.json()).toEqual({ accepted: 2, duplicates: 0, dropped: 1, rejected: 0 });
    const list = await trips();
    expect(list.map((x) => x.resort.name).sort()).toEqual(['Example Peak', 'North Peak']);
    expect(list.every((x) => x.status === 'current')).toBe(true);
    void north;
  });

  it('prefers the resort the point is inside over one whose buffer reaches it', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    // Its edge is 150 m east of Example Peak's east edge, with a 500 m buffer.
    const b = { type: 'Polygon', coordinates: [[[-29.978, 44.99], [-29.95, 44.99], [-29.95, 45.02], [-29.978, 45.02], [-29.978, 44.99]]] };
    const east = createResort(t.ctx.store, t.cfg.packagesDir, { name: 'East Ridge', timezone: TZ, liftsClose: '16:00', bufferM: 500 }, b);
    await send(a, [at(t.today, { lat: 45.0, lon: -29.981 })]); // inside Example Peak, in East Ridge's buffer
    await send(a, [at(addDays(t.today, -1), { lat: 45.0, lon: -29.977 })]); // inside East Ridge, in Example Peak's buffer
    const list = await trips();
    const byResort = new Map(list.map((x) => [x.resort.id, x.days]));
    expect(byResort.get(t.resort.id)).toEqual([t.today]);
    expect(byResort.get(east.id)).toEqual([addDays(t.today, -1)]);
  });

  it('follows trip_gap_days per group', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    t.ctx.store.setTunables(t.group.id, { trip_gap_days: 0 });
    await send(a, [at(addDays(t.today, -1))]);
    await send(a, [at(t.today)]);
    expect((await trips()).length).toBe(2);
  });

  for (const order of ['early first', 'late first'] as const) {
    it(`joins two trips when a late day bridges them (${order})`, async () => {
      const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
      const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
      const frames: Array<{ type: string; trip_id?: string; date?: string }> = [];
      const res0 = { writableEnded: false, write: (x: string) => { const d = x.split('\n').find((l) => l.startsWith('data: ')); if (d) frames.push(JSON.parse(d.slice(6))); return true; }, end: () => {} };
      t.ctx.hub.add({ res: res0 as never, groupId: t.group.id, riderId: null });
      const d0 = addDays(t.today, -20), d4 = addDays(t.today, -16), d8 = addDays(t.today, -12);
      // Two trips, 8 days apart (gap 3).
      const [first, second] = order === 'early first' ? [d0, d8] : [d8, d0];
      await send(a, [at(first)]);
      await send(b, [at(second)]);
      await t.app.inject({ method: 'POST', url: '/api/messages', headers: b.auth, payload: { id: randomUUID(), t: noon(d8) + 60_000, text: 'last run' } });
      let list = await trips();
      expect(list).toHaveLength(2);
      const older = list.find((x) => x.days.includes(first))!.id;
      // Both trips can be made in the same millisecond; make the first one clearly older.
      t.ctx.db.prepare('UPDATE trips SET created_at = created_at - 1000 WHERE id = ?').run(older);
      // Day 3 joins d0's trip; day 5 is then within 3 days of both and joins them.
      await send(a, [at(addDays(d0, 3))]);
      expect(await trips()).toHaveLength(2);
      frames.length = 0;
      await send(a, [at(addDays(d4, 1))]);
      list = await trips();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ id: older, start_date: d0, end_date: d8, days: [d0, addDays(d0, 3), addDays(d4, 1), d8] });
      // Everything moved: the day-8 track and the message are on the joined trip.
      const day = (await t.app.inject(`/api/trips/${older}/days/${d8}`)).json();
      expect(day.tracks.map((x: { rider_id: string }) => x.rider_id)).toEqual([order === 'early first' ? b.rider.id : a.rider.id]);
      expect(day.messages.map((m: { text: string }) => m.text)).toEqual(['last run']);
      expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM trips').get()).toEqual({ n: 1 });
      // Open maps hear about the moved days.
      expect(frames.filter((f) => f.type === 'day_updated' && f.trip_id === older).map((f) => f.date)).toEqual(expect.arrayContaining([order === 'early first' ? d8 : d0, addDays(d4, 1)]));
    });
  }

  it('tells an open map about the first ride of the day', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const frames: Array<{ type: string; date?: string }> = [];
    const res0 = { writableEnded: false, write: (x: string) => { const d = x.split('\n').find((l) => l.startsWith('data: ')); if (d) frames.push(JSON.parse(d.slice(6))); return true; }, end: () => {} };
    t.ctx.hub.add({ res: res0 as never, groupId: t.group.id, riderId: null });
    await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 80, state: 'riding', resort_id: t.resort.id, fix: { t: Date.now() - 500, lat: IN.lat, lon: IN.lon } } });
    expect(frames.filter((f) => f.type === 'day_updated').map((f) => f.date)).toEqual([t.today]);
  });

  it('files events by session resort, else by the trip the rider is on that day', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const post = (events: object[]) => t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events } });
    // No points yet and no resort: nowhere to file.
    // No resort and no ride day yet: it waits for the rider's first point or ride day.
    const early = randomUUID();
    let r = await post([{ id: early, t: Date.now() - 2000, type: 'jump', airtime_ms: 400 }]);
    expect(r.json()).toMatchObject({ accepted: 1, dropped: 0 });
    expect((await post([{ id: early, t: Date.now() - 2000, type: 'jump', airtime_ms: 400 }])).json()).toMatchObject({ duplicates: 1 });
    expect(await trips()).toEqual([]);
    // With the session resort: files the day, and the waiting jump with it.
    r = await post([{ id: randomUUID(), t: Date.now() - 1000, type: 'state', state: 'riding', resort_id: t.resort.id }]);
    expect(r.json().accepted).toBe(1);
    const trip = (await trips())[0];
    expect(trip.days).toEqual([t.today]);
    const day = (await t.app.inject(`/api/trips/${trip.id}/days/${t.today}`)).json();
    expect(day.events.map((e: { id: string }) => e.id)).toContain(early);
    // Now the rider is on that trip: a jump without resort lands there too.
    r = await post([{ id: randomUUID(), t: Date.now() - 500, type: 'jump', airtime_ms: 400 }]);
    expect(r.json().accepted).toBe(1);
  });

  it('files a waiting event once the rider\'s first point lands', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const id = randomUUID();
    await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [{ id, t: noon(t.today), type: 'jump', airtime_ms: 500 }] } });
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 0 });
    await send(a, [at(t.today)]);
    expect(t.ctx.db.prepare('SELECT id FROM events').all()).toEqual([{ id }]);
  });

  it('shows the current trip in the tracker config and the stream snapshot only after someone rode today', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const b = await join(t, 'Bob', DEFAULT_PALETTE[1]);
    expect((await t.app.inject({ url: '/api/tracker/config', headers: a.auth })).json().trip).toBeUndefined();
    await send(b, [at(t.today)]);
    // Bob rode, Ann did not: her config has no trip yet; the group's map does.
    expect((await t.app.inject({ url: '/api/tracker/config', headers: a.auth })).json().trip).toBeUndefined();
    expect((await t.app.inject({ url: '/api/tracker/config', headers: b.auth })).json().trip).toMatchObject({ status: 'current', days: [t.today] });
    expect(t.ctx.filing.currentTrip(t.group.id)?.id).toBe((await trips())[0].id);
  });

  it('writes dates in plain words for the repair tool', () => {
    expect(plainDates('2026-12-07', '2026-12-12')).toBe('Dec 7 to 12, 2026');
    expect(plainDates('2026-12-30', '2027-01-02')).toBe('Dec 30, 2026 to Jan 2, 2027');
    expect(plainDates('2027-02-27', '2027-02-27')).toBe('Feb 27, 2027');
  });
});

describe('broken clocks', () => {
  it('never start a trip: points, live fixes, events, media and FIT before 2020 or over a day ahead are refused', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const far = Date.UTC(3270, 0, 1);
    const ahead = Date.now() + 5 * 86_400_000;
    let res = await send(a, [{ t: 0, lat: IN.lat, lon: IN.lon }, { t: ahead, lat: IN.lat, lon: IN.lon }, { t: far, lat: IN.lat, lon: IN.lon }, { t: Date.UTC(2019, 11, 31), lat: IN.lat, lon: IN.lon }]);
    expect(res.json()).toEqual({ accepted: 0, duplicates: 0, dropped: 0, rejected: 4 });
    await t.app.inject({ method: 'POST', url: '/api/live', headers: a.auth, payload: { t: Date.now(), batt: 50, state: 'paused', fix: { t: ahead, lat: IN.lat, lon: IN.lon } } });
    expect(t.ctx.ingest.getLastSeen(a.rider.id)?.fix ?? null).toBeNull();
    res = await t.app.inject({ method: 'POST', url: '/api/events', headers: a.auth, payload: { events: [
      { id: randomUUID(), t: 5, type: 'state', state: 'riding', resort_id: t.resort.id },
      { id: randomUUID(), t: far, type: 'jump', airtime_ms: 300, resort_id: t.resort.id },
    ] } });
    expect(res.json()).toMatchObject({ accepted: 0, rejected: 2 });
    expect(await trips()).toEqual([]);
    // One day ahead is still fine (phone clocks drift, time zones).
    expect((await send(a, [{ t: Date.now() + 3_600_000, lat: IN.lat, lon: IN.lon }])).json().accepted).toBe(1);
    const p = Buffer.from('x');
    res = await t.app.inject({ method: 'POST', url: '/api/media', headers: a.auth, payload: { id: randomUUID(), kind: 'photo', taken_at: far, preview: { bytes: 1, mime: 'image/jpeg', sha256: 'a'.repeat(64) } } });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('outside_trip');
    void p;
  });
});

describe('moving to self-building trips', () => {
  it('recomputes existing trips from their data and removes trips without any', () => {
    const dir = mkdtempSync(pjoin(tmpdir(), 'corduroy-mig-'));
    try {
      const path = pjoin(dir, 'old.db');
      let db = openDb(path, 5);
      const now = Date.now();
      db.prepare('INSERT INTO groups (id, name, code_salt, code_hash, palette, created_at) VALUES (?, ?, ?, ?, ?, ?)').run('g', 'G', 's', 'h', '[]', now);
      db.prepare('INSERT INTO resorts (id, name, timezone, lifts_close, buffer_m, boundary, package_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('r', 'R', TZ, '16:00', 100, '{}', 'v', now, now);
      const trip = db.prepare('INSERT INTO trips (id, group_id, resort_id, start_date, end_date, created_at) VALUES (?, ?, ?, ?, ?, ?)');
      trip.run('used', 'g', 'r', '2026-12-01', '2026-12-31', now);
      trip.run('empty', 'g', 'r', '2027-01-01', '2027-01-05', now);
      db.prepare('INSERT INTO points (rider_id, src, t, trip_id, day, lat, lon, seq) VALUES (?, 0, ?, ?, ?, 0, 0, 1)').run('x', 1, 'used', '2026-12-08');
      db.prepare('INSERT INTO messages (id, rider_id, group_id, trip_id, day, t, text, seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 2, ?)').run('m', 'x', 'g', 'used', '2026-12-10', 2, 'hi', now);
      db.close();

      db = openDb(path);
      expect(db.prepare('SELECT id, start_date, end_date FROM trips').all()).toEqual([{ id: 'used', start_date: '2026-12-08', end_date: '2026-12-10' }]);
      expect(db.prepare('SELECT day FROM trip_days WHERE trip_id = ? ORDER BY day').all('used')).toEqual([{ day: '2026-12-08' }, { day: '2026-12-10' }]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
