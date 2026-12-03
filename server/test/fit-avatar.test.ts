import { Encoder, Profile } from '@garmin/fitsdk';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StreamEvent } from '../src/contract.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { IN, OUT, join, setup, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

const semi = (deg: number) => Math.round((deg * 2 ** 31) / 180);

/** A FIT activity: `n` fixes inside the example boundary, plus one far outside. */
function fitFile(start: number, n: number): Buffer {
  const enc = new Encoder();
  enc.onMesg(Profile.MesgNum.FILE_ID, { manufacturer: 'garmin', product: 0, timeCreated: new Date(start), type: 'activity' });
  for (let i = 0; i < n; i++) {
    enc.onMesg(Profile.MesgNum.RECORD, { timestamp: new Date(start + i * 1000), positionLat: semi(IN.lat + i * 0.0001), positionLong: semi(IN.lon), enhancedAltitude: 3000 - i, enhancedSpeed: 9.5 });
  }
  enc.onMesg(Profile.MesgNum.RECORD, { timestamp: new Date(start + n * 1000), positionLat: semi(OUT.lat), positionLong: semi(OUT.lon) });
  enc.onMesg(Profile.MesgNum.RECORD, { timestamp: new Date(start + (n + 1) * 1000), heartRate: 120 }); // no position: skipped
  return Buffer.from(enc.close());
}

const upload = (auth: object, body: Buffer) =>
  t.app.inject({ method: 'POST', url: '/api/import/fit', headers: { ...auth, 'content-type': 'application/vnd.ant.fit' }, payload: body });

describe('FIT import', () => {
  it('stores watch fixes as garmin points, once per file', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const start = Math.floor((Date.now() - 600_000) / 1000) * 1000;
    const file = fitFile(start, 5);
    let res = await upload(a.auth, file);
    expect(res.statusCode).toBe(200);
    const first = res.json();
    expect(first).toMatchObject({ points: 5, dropped: 1, start, end: start + 5000, duplicate: false });
    // Processed before the answer: the day and its totals are in it.
    expect(first.days).toEqual([{ trip_id: t.trip.id, date: t.today, run_count: expect.any(Number), vertical_m: expect.any(Number) }]);
    res = await upload(a.auth, file);
    expect(res.json()).toEqual({ ...first, duplicate: true });

    const day = (await t.app.inject(`/api/trips/${t.trip.id}/days/${t.today}`)).json();
    expect(day.tracks[0].src).toEqual([1, 1, 1, 1, 1]);
    expect(day.tracks[0].alt[0]).toBeCloseTo(3000, -1); // processing may refine it
    expect(day.tracks[0].spd[0]).toBeCloseTo(9.5);
    expect(t.ctx.processor.catchUp()).toBe(0); // processed already
  });

  it('takes a file again once its resort exists', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const real = t.resort.boundary;
    const far = JSON.stringify({ type: 'Polygon', coordinates: [[[10, 10], [10.01, 10], [10.01, 10.01], [10, 10.01], [10, 10]]] });
    t.ctx.db.prepare('UPDATE resorts SET boundary = ?, updated_at = updated_at + 1 WHERE id = ?').run(far, t.resort.id);
    const file = fitFile(Math.floor((Date.now() - 600_000) / 1000) * 1000, 4);
    let res = (await upload(a.auth, file)).json();
    expect(res).toMatchObject({ points: 0, dropped: 5, duplicate: false });
    expect(t.ctx.db.prepare('SELECT COUNT(*) AS n FROM fit_imports').get()).toEqual({ n: 0 });
    t.ctx.db.prepare('UPDATE resorts SET boundary = ?, updated_at = updated_at + 2 WHERE id = ?').run(real, t.resort.id);
    res = (await upload(a.auth, file)).json();
    expect(res).toMatchObject({ points: 4, dropped: 1, duplicate: false });
    const again = (await upload(a.auth, file)).json();
    expect(again).toEqual({ ...res, duplicate: true });
  });

  it('refuses what is not a FIT file, and needs a token', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const res = await upload(a.auth, Buffer.from('not a fit file at all'));
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('invalid');
    expect((await upload({}, fitFile(Date.now() - 60_000, 2))).statusCode).toBe(401);
  });
});

describe('avatar', () => {
  it('crops, resizes, serves and removes a profile picture', async () => {
    const a = await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const frames: StreamEvent[] = [];
    const res0 = { writableEnded: false, write: (s: string) => { const d = s.split('\n').find((l) => l.startsWith('data: ')); if (d) frames.push(JSON.parse(d.slice(6))); return true; }, end: () => {} };
    t.ctx.hub.add({ res: res0 as never, groupId: t.group.id, riderId: null });

    const png = await sharp({ create: { width: 900, height: 400, channels: 3, background: '#3366cc' } }).png().toBuffer();
    let res = await t.app.inject({ method: 'PUT', url: '/api/me/avatar', headers: { ...a.auth, 'content-type': 'image/png' }, payload: png });
    expect(res.statusCode).toBe(200);
    const url = res.json().avatar_url as string;
    expect(url).toMatch(new RegExp(`^/api/riders/${a.rider.id}/avatar\\?v=\\d+$`));
    expect(frames.find((e) => e.type === 'rider')?.rider?.avatar_url).toBe(url);

    const img = await t.app.inject(url);
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/jpeg');
    const meta = await sharp(img.rawPayload).metadata();
    expect([meta.width, meta.height]).toEqual([256, 256]);
    expect((await t.app.inject({ url: '/api/me', headers: a.auth })).json().rider.avatar_url).toBe(url);

    res = await t.app.inject({ method: 'PUT', url: '/api/me/avatar', headers: { ...a.auth, 'content-type': 'image/jpeg' }, payload: Buffer.from('nope') });
    expect(res.statusCode).toBe(422);

    res = await t.app.inject({ method: 'DELETE', url: '/api/me/avatar', headers: a.auth });
    expect(res.statusCode).toBe(204);
    expect((await t.app.inject({ url: '/api/me', headers: a.auth })).json().rider.avatar_url).toBeNull();
    expect((await t.app.inject(url)).statusCode).toBe(404);
  });
});
