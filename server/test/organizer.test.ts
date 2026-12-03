import { randomUUID, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pjoin } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StreamEvent } from '../src/contract.js';
import { openDb } from '../src/db.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { CODE, IN, join, ndjson, rode, setup, track, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

type Rider = Awaited<ReturnType<typeof join>>;
const [red, green, yellow] = DEFAULT_PALETTE;

function listen() {
  const frames: StreamEvent[] = [];
  const res = { writableEnded: false, write: (s: string) => { const d = s.split('\n').find((l) => l.startsWith('data: ')); if (d) frames.push(JSON.parse(d.slice(6))); return true; }, end: () => {} };
  t.ctx.hub.add({ res: res as never, groupId: t.group.id, riderId: null });
  return frames;
}
const req = (r: Rider | null, method: 'PATCH' | 'DELETE' | 'GET', url: string, payload?: object) =>
  t.app.inject({ method, url, headers: r ? r.auth : {}, ...(payload ? { payload } : {}) });

describe('organizers', () => {
  it('makes the first rider the organizer and lets organizers name others', async () => {
    const a = await join(t, 'Ann', red);
    const b = await join(t, 'Bob', green);
    expect(a.rider).toMatchObject({ organizer: true });
    expect(b.rider).toMatchObject({ organizer: false });
    const frames = listen();
    expect((await req(b, 'PATCH', `/api/riders/${a.rider.id}`, { organizer: false })).statusCode).toBe(403);
    let res = await req(a, 'PATCH', `/api/riders/${a.rider.id}`, { organizer: false });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('last_organizer');
    res = await req(a, 'PATCH', `/api/riders/${b.rider.id}`, { organizer: true });
    expect(res.json()).toMatchObject({ id: b.rider.id, organizer: true });
    expect(frames.find((f) => f.type === 'rider')?.rider).toMatchObject({ id: b.rider.id, organizer: true });
    // Now Ann can step down.
    expect((await req(a, 'PATCH', `/api/riders/${a.rider.id}`, { organizer: false })).json().organizer).toBe(false);
    expect((await req(b, 'PATCH', `/api/riders/${a.rider.id}`, { organizer: 'yes' })).statusCode).toBe(422);
    expect((await req(b, 'PATCH', `/api/riders/${randomUUID()}`, { organizer: true })).statusCode).toBe(404);
  });

  it('renames the group and changes its code; joined phones keep working', async () => {
    const a = await join(t, 'Ann', red);
    const b = await join(t, 'Bob', green);
    expect((await req(b, 'PATCH', '/api/group', { name: 'Nope' })).statusCode).toBe(403);
    expect((await req(a, 'PATCH', '/api/group', {})).statusCode).toBe(422);
    expect((await req(a, 'PATCH', '/api/group', { code: 'abc' })).statusCode).toBe(422);
    const res = await req(a, 'PATCH', '/api/group', { name: 'Ski Family', code: 'new snow day' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: t.group.id, name: 'Ski Family' });
    expect((await req(b, 'GET', '/api/me')).json().group.name).toBe('Ski Family');
    expect((await t.app.inject(`/api/group/riders?code=${encodeURIComponent(CODE)}`)).statusCode).toBe(403);
    expect((await t.app.inject('/api/group/riders?code=New%20Snow%20Day')).statusCode).toBe(200);
  });
});

describe('removing riders', () => {
  it('removes a rider with everything they recorded and frees their color', async () => {
    const a = await join(t, 'Ann', red);
    const b = await join(t, 'Bob', green);
    const c = await join(t, 'Cat', yellow);
    t.ctx.db.prepare('DELETE FROM trip_days').run();
    // Bob rides alone on a day 20 days ago (a trip only he has), and today with Ann.
    const old = Date.now() - 20 * 86_400_000;
    await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(track(3, old)), headers: { ...b.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
    await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(track(3)), headers: { ...b.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
    await rode(t, a);
    await t.app.inject({ method: 'POST', url: '/api/messages', headers: b.auth, payload: { id: randomUUID(), t: Date.now() - 500, text: 'see you at the top' } });
    const preview = randomBytes(50);
    const mid = randomUUID();
    await t.app.inject({ method: 'POST', url: '/api/media', headers: b.auth, payload: { id: mid, kind: 'photo', taken_at: Date.now() - 2000, preview: { bytes: 50, mime: 'image/jpeg', sha256: createHash('sha256').update(preview).digest('hex') } } });
    await t.app.inject({ method: 'PATCH', url: `/api/media/${mid}/preview`, headers: { ...b.auth, 'upload-offset': '0', 'content-type': 'application/octet-stream' }, payload: preview });
    expect(existsSync(t.ctx.media.path(mid, 'preview'))).toBe(true);
    expect((await t.app.inject('/api/trips')).json().trips).toHaveLength(2);

    expect((await req(c, 'DELETE', `/api/riders/${b.rider.id}`)).statusCode).toBe(403);
    const frames = listen();
    expect((await req(a, 'DELETE', `/api/riders/${b.rider.id}`)).statusCode).toBe(204);
    expect((await req(b, 'GET', '/api/me')).statusCode).toBe(401);
    expect(frames.some((f) => f.type === 'media_removed' && f.media_id === mid)).toBe(true);
    expect(frames.some((f) => f.type === 'day_updated')).toBe(true);
    for (const table of ['points', 'media', 'messages', 'devices', 'last_seen']) {
      expect(t.ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table === 'devices' ? 'rider_id' : 'rider_id'} = ?`).get(b.rider.id)).toEqual({ n: 0 });
    }
    expect(existsSync(t.ctx.media.path(mid, 'preview'))).toBe(false);
    // His solo trip is gone; today's trip stays (Ann rode).
    const trips = (await t.app.inject('/api/trips')).json().trips;
    expect(trips).toHaveLength(1);
    expect(trips[0].days).toEqual([t.today]);
    // His color is free again.
    const screen = (await t.app.inject(`/api/group/riders?code=${encodeURIComponent(CODE)}`)).json();
    expect(screen.palette.find((p: { color: string }) => p.color === green).taken_by).toBeNull();
  });

  it('lets a rider remove themself, but never the last organizer', async () => {
    const a = await join(t, 'Ann', red);
    const b = await join(t, 'Bob', green);
    let res = await req(a, 'DELETE', `/api/riders/${a.rider.id}`);
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('last_organizer');
    expect((await req(b, 'DELETE', `/api/riders/${b.rider.id}`)).statusCode).toBe(204);
    res = await req(a, 'DELETE', `/api/riders/${randomUUID()}`);
    expect(res.statusCode).toBe(404);
  });
});

describe('removing trips', () => {
  it('removes a trip with its data for organizers, keeping its messages', async () => {
    const a = await join(t, 'Ann', red);
    const b = await join(t, 'Bob', green);
    await rode(t, a);
    const msg = randomUUID();
    await t.app.inject({ method: 'POST', url: '/api/messages', headers: a.auth, payload: { id: msg, t: Date.now() - 500, text: 'first chair' } });
    expect((await req(b, 'DELETE', `/api/trips/${t.trip.id}`)).statusCode).toBe(403);
    const frames = listen();
    expect((await req(a, 'DELETE', `/api/trips/${t.trip.id}`)).statusCode).toBe(204);
    expect((await t.app.inject('/api/trips')).json().trips).toEqual([]);
    expect(frames.find((f) => f.type === 'day_updated')).toMatchObject({ trip_id: t.trip.id });
    expect((await t.app.inject('/api/messages')).json().messages[0]).toMatchObject({ id: msg, trip_id: null });
    expect((await req(a, 'DELETE', `/api/trips/${t.trip.id}`)).statusCode).toBe(404);
  });
});

describe('hidden resorts', () => {
  it('hides a test area from everyone but organizers, still filing what is recorded there', async () => {
    const a = await join(t, 'Ann', red);
    const b = await join(t, 'Bob', green);
    expect((await req(b, 'PATCH', `/api/resorts/${t.resort.id}`, { hidden: true })).statusCode).toBe(403);
    let res = await req(a, 'PATCH', `/api/resorts/${t.resort.id}`, { hidden: true });
    expect(res.json()).toMatchObject({ id: t.resort.id, hidden: true });
    expect((await req(a, 'PATCH', `/api/resorts/${randomUUID()}`, { hidden: true })).statusCode).toBe(404);

    expect((await t.app.inject('/api/resorts')).json().resorts).toEqual([]);
    expect((await req(b, 'GET', '/api/resorts')).json().resorts).toEqual([]);
    expect((await req(a, 'GET', '/api/resorts')).json().resorts).toEqual([expect.objectContaining({ id: t.resort.id, hidden: true })]);
    // No START there: not in anyone's tracker config.
    expect((await req(a, 'GET', '/api/tracker/config')).json().resorts).toEqual([]);

    // Points there are still filed, and only organizers see the trip.
    res = await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(track(3)), headers: { ...b.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
    expect(res.json().accepted).toBe(3);
    expect((await t.app.inject('/api/trips')).json().trips).toEqual([]);
    expect((await req(b, 'GET', '/api/trips')).json().trips).toEqual([]);
    expect((await req(a, 'GET', '/api/trips')).json().trips.map((x: { id: string }) => x.id)).toEqual([t.trip.id]);
    const day = `/api/trips/${t.trip.id}/days/${t.today}`;
    expect((await t.app.inject(day)).statusCode).toBe(404);
    expect((await req(b, 'GET', day)).statusCode).toBe(404);
    expect((await req(a, 'GET', day)).statusCode).toBe(200);
    expect((await t.app.inject(`/api/resorts/${t.resort.id}/package`)).statusCode).toBe(404);
    expect((await req(a, 'GET', `/api/resorts/${t.resort.id}/package`)).statusCode).toBe(200);

    // Shown again.
    await req(a, 'PATCH', `/api/resorts/${t.resort.id}`, { hidden: false });
    const list = (await t.app.inject('/api/resorts')).json().resorts;
    expect(list).toHaveLength(1);
    expect(list[0].hidden).toBeUndefined();
    void IN;
  });
});

describe('migration to organizers', () => {
  it('makes each group\'s first rider its organizer', () => {
    const dir = mkdtempSync(pjoin(tmpdir(), 'corduroy-mig7-'));
    try {
      const path = pjoin(dir, 'old.db');
      let db = openDb(path, 6);
      const ins = db.prepare('INSERT INTO riders (id, group_id, name, color, media_public, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)');
      for (const g of ['g1', 'g2']) db.prepare('INSERT INTO groups (id, name, code_salt, code_hash, palette, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(g, g, 's', 'h', '[]', 1);
      ins.run('aaron', 'g1', 'Aaron', '#000001', 10, 10);
      ins.run('later', 'g1', 'Later', '#000002', 20, 20);
      ins.run('solo', 'g2', 'Solo', '#000003', 30, 30);
      db.close();
      db = openDb(path);
      expect(db.prepare('SELECT id FROM riders WHERE organizer = 1 ORDER BY id').all()).toEqual([{ id: 'aaron' }, { id: 'solo' }]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
