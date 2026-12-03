// Fake rider for developing and demoing the web map.
//
//   npx tsx scripts/simulate-rider.ts --server http://localhost:8080 --code "the code" --name Sim1
//
// Joins (same name = same rider on every run), then rides laps inside the
// first resort's boundary (or --resort NAME): up a lift, down a zig-zag run with the odd jump,
// a short pause at the bottom. It sends live pings like the phone app does
// and uploads the detailed track in gzipped batches. --backfill-min N first
// uploads N minutes of history ending now, so the map has a track at once;
// --once stops after that. Ctrl-C sends a final batch and a stopped ping.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import type { GeoJsonPolygon, Point } from '../src/contract.js';
import { bbox, extractBoundary, inside } from '../src/geo.js';

const { values: args } = parseArgs({
  options: {
    server: { type: 'string', default: 'http://localhost:8080' },
    code: { type: 'string' },
    name: { type: 'string', default: 'Sim Rider' },
    color: { type: 'string' },
    boundary: { type: 'string' },
    resort: { type: 'string' },
    'backfill-min': { type: 'string', default: '0' },
    once: { type: 'boolean', default: false },
    seed: { type: 'string' },
  },
});

if (!args.code) {
  console.error('usage: simulate-rider --code CODE [--server URL] [--name NAME] [--color #rrggbb] [--resort NAME] [--boundary FILE] [--backfill-min N] [--once]');
  process.exit(1);
}

const server = args.server!.replace(/\/$/, '');
const name = args.name!;

// Deterministic randomness per rider name, so a rerun rides the same mountain.
let rngState = createHash('sha256').update(args.seed ?? name).digest().readUInt32LE(0) || 1;
function rand(): number {
  rngState ^= rngState << 13; rngState >>>= 0;
  rngState ^= rngState >>> 17;
  rngState ^= rngState << 5; rngState >>>= 0;
  return rngState / 0x100000000;
}

function uuidFrom(s: string): string {
  const h = createHash('sha256').update(s).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function api(method: string, path: string, body?: unknown, token?: string, extra: Record<string, string> = {}): Promise<Response> {
  const headers: Record<string, string> = { ...extra };
  if (token) headers.authorization = `Bearer ${token}`;
  let payload: BodyInit | undefined;
  if (body instanceof Buffer) payload = body;
  else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  return fetch(server + path, { method, headers, body: payload });
}

// ---------------------------------------------------------------- join

const screen = await api('GET', `/api/group/riders?code=${encodeURIComponent(args.code)}`);
if (!screen.ok) { console.error(`code check failed: ${screen.status} ${await screen.text()}`); process.exit(1); }
const joinScreen = (await screen.json()) as { group: { riders: Array<{ id: string; name: string; color: string }> }; palette: Array<{ color: string; taken_by: string | null }> };
const existing = joinScreen.group.riders.find((r) => r.name.toLowerCase() === name.toLowerCase());
const deviceId = uuidFrom(`corduroy-sim:${name}`);
const color = args.color ?? existing?.color ?? joinScreen.palette.find((p) => !p.taken_by)?.color;
const joinBody = existing
  ? { code: args.code, platform: 'android', device_id: deviceId, device_name: 'simulator', rider_id: existing.id }
  : { code: args.code, platform: 'android', device_id: deviceId, device_name: 'simulator', name, color };
const joined = await api('POST', '/api/join', joinBody);
if (!joined.ok) { console.error(`join failed: ${joined.status} ${await joined.text()}`); process.exit(1); }
const { token, rider } = (await joined.json()) as { token: string; rider: { id: string; name: string; color: string } };
console.log(`riding as ${rider.name} (${rider.color}), rider ${rider.id}`);

const cfgRes = await api('GET', '/api/tracker/config', undefined, token);
const cfg = (await cfgRes.json()) as { resorts: Array<{ resort: { id: string; name: string }; boundary: GeoJsonPolygon }>; tunables: { live_interval_s: number; batch_max_points: number } };
// Trips build themselves: riding inside a resort is all it takes.
const session = args.resort ? cfg.resorts.find((r) => r.resort.name.toLowerCase() === args.resort!.toLowerCase()) : cfg.resorts[0];
if (!session && !args.boundary) { console.error(args.resort ? `no resort named ${args.resort}` : 'the server has no resorts yet'); process.exit(1); }
const boundary = args.boundary ? extractBoundary(JSON.parse(readFileSync(args.boundary, 'utf8'))) : session!.boundary;
const resortId = session?.resort.id;
console.log(`resort: ${session?.resort.name ?? '(from file)'}; live ping every ${cfg.tunables.live_interval_s} s`);

// ---------------------------------------------------------------- path

const [w, s, e, n] = bbox(boundary);
function randomInside(): [number, number] {
  for (let i = 0; i < 10_000; i++) {
    const lon = w + rand() * (e - w), lat = s + rand() * (n - s);
    if (inside(lon, lat, boundary)) return [lon, lat];
  }
  throw new Error('could not find a point inside the boundary');
}
function lineInside(a: [number, number], b: [number, number]): boolean {
  for (let i = 0; i <= 50; i++) {
    const f = i / 50;
    if (!inside(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, boundary)) return false;
  }
  return true;
}
function metersBetween(a: [number, number], b: [number, number]): number {
  const k = Math.cos((a[1] * Math.PI) / 180);
  return Math.hypot((b[0] - a[0]) * k, b[1] - a[1]) * 111_320;
}

let bottom: [number, number] = randomInside();
let top: [number, number] = randomInside();
for (let i = 0; i < 500; i++) {
  const a = randomInside(), b = randomInside();
  const d = metersBetween(a, b);
  if (d > metersBetween(bottom, top) && d < 3000 && lineInside(a, b)) { bottom = a; top = b; }
}
const liftLen = metersBetween(bottom, top);
console.log(`lap: ${Math.round(liftLen)} m lift, zig-zag run back down`);

interface Sample { p: Point; jump?: number; state?: 'riding' | 'paused' }

/** An endless lap generator at 1 Hz. */
function* laps(start: number): Generator<Sample> {
  let t = start;
  let alt = 2500 + rand() * 300;
  for (;;) {
    // Lift: straight up at 5 m/s, climbing.
    const liftS = Math.max(60, Math.round(liftLen / 5));
    const climb = 300 + rand() * 200;
    for (let i = 0; i < liftS; i++, t += 1000) {
      const f = i / liftS;
      yield { p: fix(t, bottom[0] + (top[0] - bottom[0]) * f, bottom[1] + (top[1] - bottom[1]) * f, alt + climb * f, 5) };
    }
    alt += climb;
    // Run: zig-zag down at 8 to 15 m/s.
    const runS = Math.max(60, Math.round((liftLen * 1.5) / 11));
    const jumpAt = rand() < 0.6 ? Math.floor(runS * (0.3 + rand() * 0.4)) : -1;
    for (let i = 0; i < runS; i++, t += 1000) {
      const f = i / runS;
      const lon = top[0] + (bottom[0] - top[0]) * f, lat = top[1] + (bottom[1] - top[1]) * f;
      const dx = -(bottom[1] - top[1]), dy = bottom[0] - top[0];
      const len = Math.hypot(dx, dy) || 1;
      let wig = Math.sin(f * Math.PI * 8) * 0.08 * Math.min(f, 1 - f) * 4;
      let plon = lon + (dx / len) * wig * (liftLen / 111_320) * 0.3, plat = lat + (dy / len) * wig * (liftLen / 111_320) * 0.3;
      if (!inside(plon, plat, boundary)) { plon = lon; plat = lat; wig = 0; }
      yield { p: fix(t, plon, plat, alt - climb * f, 8 + 7 * Math.sin(f * Math.PI)), jump: i === jumpAt ? 300 + Math.round(rand() * 900) : undefined };
    }
    alt -= climb;
    // Pause at the bottom.
    const pauseS = 30 + Math.round(rand() * 60);
    yield { p: fix(t, bottom[0], bottom[1], alt, 0), state: 'paused' };
    t += pauseS * 1000;
    yield { p: fix(t, bottom[0], bottom[1], alt, 0), state: 'riding' };
    t += 1000;
  }
}

function fix(t: number, lon: number, lat: number, alt: number, spd: number): Point {
  const r = () => (rand() - 0.5) * 0.00002;
  return { t, lat: lat + r(), lon: lon + r(), alt: Math.round(alt * 10) / 10, p: Math.round((1013.25 * Math.exp(-alt / 8434)) * 100) / 100, spd: Math.round(spd * 10) / 10, acc: 4 + Math.round(rand() * 6) };
}

// ---------------------------------------------------------------- send

let pending: Point[] = [];
const pendingEvents: object[] = [];
let state: 'riding' | 'paused' = 'riding';
let batt = 95;
let last: Point | null = null;

async function flush(): Promise<void> {
  if (pendingEvents.length) {
    const evs = pendingEvents.splice(0);
    const r = await api('POST', '/api/events', { events: evs }, token);
    console.log(`events: ${JSON.stringify(await r.json())}`);
  }
  while (pending.length) {
    const chunk = pending.splice(0, cfg.tunables.batch_max_points);
    const body = gzipSync(chunk.map((p) => JSON.stringify(p)).join('\n') + '\n');
    try {
      const r = await api('POST', '/api/points/batch', body, token, { 'content-encoding': 'gzip', 'content-type': 'application/x-ndjson', 'x-batch-id': randomUUID() });
      console.log(`batch of ${chunk.length}: ${r.status} ${await r.text()}`);
    } catch (err) {
      pending.unshift(...chunk); // keep it for the next try, like the phone does
      throw err;
    }
  }
}

async function ping(extra: object = {}): Promise<void> {
  const body: Record<string, unknown> = { t: Date.now(), batt: Math.round(batt), state, resort_id: resortId, ...extra };
  if (last && (state === 'riding' || Date.now() - last.t < 120_000)) body.fix = last;
  const r = await api('POST', '/api/live', body, token);
  if (r.status !== 204) console.warn(`live ping: ${r.status} ${await r.text()}`);
}

function take(sm: Sample): void {
  pending.push(sm.p);
  last = sm.p;
  if (sm.jump) pendingEvents.push({ id: randomUUID(), t: sm.p.t, type: 'jump', airtime_ms: sm.jump, resort_id: resortId });
  if (sm.state && sm.state !== state) {
    state = sm.state;
    pendingEvents.push({ id: randomUUID(), t: sm.p.t, type: 'state', state, resort_id: resortId });
  }
}

const backfillMin = Number(args['backfill-min']);
const now = Date.now();
const gen = laps(backfillMin > 0 ? now - backfillMin * 60_000 : now);

if (backfillMin > 0) {
  for (;;) {
    const sm = gen.next().value as Sample;
    if (sm.p.t > now) break;
    take(sm);
  }
  await flush();
  await ping();
  console.log(`backfilled ${backfillMin} min`);
}
if (args.once) process.exit(0);

let stopping = false;
process.on('SIGINT', () => {
  if (stopping) process.exit(1);
  stopping = true;
  void (async () => {
    await flush();
    state = 'paused';
    await api('POST', '/api/live', { t: Date.now(), batt: Math.round(batt), state: 'stopped', reason: 'user', resort_id: resortId }, token);
    console.log('stopped');
    process.exit(0);
  })();
});

let lastPing = 0, lastBatch = Date.now();
for (;;) {
  if (stopping) break;
  const sm = gen.next().value as Sample;
  const wait = sm.p.t - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  if (stopping) break;
  const stateBefore = state;
  take(sm);
  batt = Math.max(15, batt - 0.004);
  const changed = state !== stateBefore;
  if (changed || Date.now() - lastPing >= cfg.tunables.live_interval_s * 1000) {
    lastPing = Date.now();
    await ping().catch((err) => console.warn(`live ping failed: ${err}`));
  }
  if (Date.now() - lastBatch >= 60_000) {
    lastBatch = Date.now();
    await flush().catch((err) => console.warn(`batch failed, will retry: ${err}`));
  }
}
