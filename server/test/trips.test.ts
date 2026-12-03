import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createResort } from '../src/packages.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { plainDates } from '../src/trips.js';
import { addDays } from '../src/time.js';
import { BOUNDARY, IN, join, ndjson, setup, track, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

type Rider = Awaited<ReturnType<typeof join>>;
const post = (r: Rider | null, payload: object) => t.app.inject({ method: 'POST', url: '/api/trips', headers: r ? r.auth : {}, payload });
const patch = (r: Rider, id: string, payload: object) => t.app.inject({ method: 'PATCH', url: `/api/trips/${id}`, headers: r.auth, payload });
const del = (r: Rider, id: string) => t.app.inject({ method: 'DELETE', url: `/api/trips/${id}`, headers: r.auth });

describe('resorts', () => {
  it('lists resorts that have a map package, by name', async () => {
    const other = createResort(t.ctx.store, t.cfg.packagesDir, { name: 'Alpha Bowl', timezone: 'America/Denver', liftsClose: '15:30', bufferM: 100 }, BOUNDARY);
    t.ctx.store.upsertResort({ id: randomUUID(), name: 'No Map Yet', timezone: 'America/Denver', lifts_close: '16:00', buffer_m: 0, boundary: JSON.stringify(BOUNDARY.features[0].geometry), package_version: 'x' });
    const res = (await t.app.inject('/api/resorts')).json();
    expect(res.resorts.map((r: { name: string }) => r.name)).toEqual(['Alpha Bowl', 'Example Peak']);
    expect(res.resorts[0]).toEqual({ id: other.id, name: 'Alpha Bowl', timezone: 'America/Denver', lifts_close: '15:30', buffer_m: 100, package_version: other.package_version });
  });
});

describe('trips from the app', () => {
  it('creates a trip, idempotent on id, and the tracker picks it up', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    t.ctx.db.prepare('DELETE FROM trips').run();
    const id = randomUUID();
    const body = { id, resort_id: t.resort.id, start_date: addDays(t.today, 3), end_date: addDays(t.today, 8) };
    let res = await post(a, body);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id, group_id: t.group.id, start_date: body.start_date, end_date: body.end_date, status: 'upcoming', resort: { id: t.resort.id, name: 'Example Peak' } });
    res = await post(a, { ...body, end_date: addDays(t.today, 9) });
    expect(res.statusCode).toBe(200);
    expect(res.json().end_date).toBe(body.end_date);
    expect((await t.app.inject('/api/trips')).json().trips.map((x: { id: string }) => x.id)).toEqual([id]);
    const cfg = (await t.app.inject({ url: '/api/tracker/config', headers: a.auth })).json();
    expect(cfg.trip.id).toBe(id);
    expect(cfg.boundary.type).toBe('Polygon');
  });

  it('checks dates, resort and overlap', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const base = { resort_id: t.resort.id };
    let res = await post(a, { ...base, id: randomUUID(), start_date: '2027-01-10', end_date: '2027-01-09' });
    expect(res.statusCode).toBe(422);
    expect(res.json().details.end_date).toBeDefined();
    res = await post(a, { ...base, id: randomUUID(), start_date: '2027-01-01', end_date: '2027-03-03' });
    expect(res.statusCode).toBe(422);
    expect((await post(a, { ...base, id: randomUUID(), start_date: '2027-01-01', end_date: '2027-03-02' })).statusCode).toBe(200);
    expect((await post(a, { ...base, id: randomUUID(), start_date: '2027-02-30', end_date: '2027-03-02' })).statusCode).toBe(422);
    res = await post(a, { id: randomUUID(), resort_id: randomUUID(), start_date: '2028-01-01', end_date: '2028-01-02' });
    expect(res.statusCode).toBe(404);
    expect((await post(null, { ...base, id: randomUUID(), start_date: '2028-01-01', end_date: '2028-01-02' })).statusCode).toBe(401);

    // The setup trip covers yesterday to tomorrow.
    res = await post(a, { ...base, id: randomUUID(), start_date: addDays(t.today, 1), end_date: addDays(t.today, 4) });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('trip_overlap');
    expect(res.json().message).toBe(`Those dates overlap the trip to Example Peak, ${plainDates(t.trip.start_date, t.trip.end_date)}.`);
    expect(res.json().message).not.toMatch(/—/);
    expect((await post(a, { ...base, id: randomUUID(), start_date: addDays(t.today, 2), end_date: addDays(t.today, 4) })).statusCode).toBe(200);
  });

  it('writes dates in plain words', () => {
    expect(plainDates('2026-12-07', '2026-12-12')).toBe('Dec 7 to 12, 2026');
    expect(plainDates('2026-12-30', '2027-01-02')).toBe('Dec 30, 2026 to Jan 2, 2027');
    expect(plainDates('2027-02-27', '2027-03-02')).toBe('Feb 27 to Mar 2, 2027');
    expect(plainDates('2027-02-27', '2027-02-27')).toBe('Feb 27, 2027');
  });

  it('edits dates any time, the resort only before data, and only within the group', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const other = createResort(t.ctx.store, t.cfg.packagesDir, { name: 'Alpha Bowl', timezone: 'America/Denver', liftsClose: '15:30', bufferM: 100 }, BOUNDARY);
    const later = (await post(a, { id: randomUUID(), resort_id: t.resort.id, start_date: addDays(t.today, 10), end_date: addDays(t.today, 12) })).json();

    let res = await patch(a, later.id, { resort_id: other.id, end_date: addDays(t.today, 14) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ resort: { id: other.id }, end_date: addDays(t.today, 14) });
    res = await patch(a, later.id, { start_date: addDays(t.today, 1) });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('trip_overlap');
    expect((await patch(a, later.id, {})).statusCode).toBe(422);
    expect((await patch(a, later.id, { end_date: addDays(t.today, 5) })).statusCode).toBe(422);
    expect((await patch(a, randomUUID(), { end_date: addDays(t.today, 20) })).statusCode).toBe(404);
    expect((await patch(a, later.id, { resort_id: randomUUID() })).statusCode).toBe(404);

    // The current trip has data: dates change, the resort does not.
    await t.app.inject({ method: 'POST', url: '/api/points/batch', payload: ndjson(track(3)), headers: { ...a.auth, 'content-encoding': 'gzip', 'x-batch-id': randomUUID() } });
    res = await patch(a, t.trip.id, { resort_id: other.id });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('trip_has_data');
    res = await patch(a, t.trip.id, { resort_id: t.resort.id, start_date: t.today, end_date: t.today });
    expect(res.statusCode).toBe(200);
    // Data filed on a day now outside the dates can still be read.
    const yesterday = addDays(t.today, -1);
    t.ctx.db.prepare('UPDATE points SET day = ? WHERE t = (SELECT MIN(t) FROM points)').run(yesterday);
    expect((await t.app.inject(`/api/trips/${t.trip.id}/days/${yesterday}`)).statusCode).toBe(200);
    expect((await t.app.inject(`/api/trips/${t.trip.id}/days/${addDays(t.today, -2)}`)).statusCode).toBe(404);

    // Another group's rider cannot touch it.
    const og = t.ctx.store.createGroup('Other family', 'other code');
    const res2 = await t.app.inject({ method: 'POST', url: '/api/join', payload: { code: 'other code', platform: 'android', device_id: randomUUID(), name: 'Zed', color: DEFAULT_PALETTE[3] } });
    const z = { auth: { authorization: `Bearer ${res2.json().token}` } } as Rider;
    expect(og.id).toBeDefined();
    expect((await patch(z, later.id, { end_date: addDays(t.today, 13) })).statusCode).toBe(403);
    expect((await del(z, later.id)).statusCode).toBe(403);
    // And its own trips do not overlap ours.
    expect((await post(z, { id: randomUUID(), resort_id: t.resort.id, start_date: t.today, end_date: t.today })).statusCode).toBe(200);
  });

  it('deletes only trips without data', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const empty = (await post(a, { id: randomUUID(), resort_id: t.resort.id, start_date: addDays(t.today, 20), end_date: addDays(t.today, 21) })).json();
    expect((await del(a, empty.id)).statusCode).toBe(204);
    expect((await del(a, empty.id)).statusCode).toBe(404);
    await t.app.inject({ method: 'POST', url: '/api/messages', headers: a.auth, payload: { id: randomUUID(), t: Date.now() - 1000, text: 'first chair?' } });
    const res = await del(a, t.trip.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('trip_has_data');
    void IN;
  });
});
