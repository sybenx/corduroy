// Tiny stand-in for the Corduroy server, for developing the web map without it.
// Contract-shaped responses (schema/openapi.yaml v0.2.2) for a made-up resort,
// plus a live stream with a few simulated riders. No dependencies.
//
//   node dev/mock-server.mjs            # http://localhost:8787, serves ../dist too
//   PORT=9000 node dev/mock-server.mjs
//   MOCK_SCENARIO=boundary-only         # package with no runs or lifts
//   MOCK_SCENARIO=3d                    # adds made-up terrain and imagery
//   MOCK_PING_MS=2000                   # how often riding riders ping (real: 45 s)
//   MOCK_PROXY=http://host:port         # serve dist/, but pass /api and /packages to a real server
import { createServer, request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMockTiles } from './mock-tiles.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const DIST = join(here, '..', 'dist');
const PORT = Number(process.env.PORT || 8787);
const SCENARIO = process.env.MOCK_SCENARIO || 'full';
const PING_MS = Number(process.env.MOCK_PING_MS || 2000);
const TZ = 'America/Denver';

const GROUP_ID = '6f1c1b1e-1a2b-4c3d-8e9f-000000000001';
const RESORT_ID = '6f1c1b1e-1a2b-4c3d-8e9f-0000000000a1';
const TRIP_ID = '6f1c1b1e-1a2b-4c3d-8e9f-0000000000b1';

// ---------------------------------------------------------------- geometry
// A made-up resort, "Juniper Ridge", in empty backcountry. Base in the south,
// ridge in the north.
const BASE_ALT = 1900, TOP_ALT = 2720, LAT0 = 47.189, LAT1 = 47.2125;
const altAt = (lat) => Math.round(BASE_ALT + ((lat - LAT0) / (LAT1 - LAT0)) * (TOP_ALT - BASE_ALT));

function curve(a, b, amp, waves, n = 24) {
  const pts = [];
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len = Math.hypot(dx, dy);
  const nx = -dy / len, ny = dx / len;
  for (let i = 0; i <= n; i++) {
    const f = i / n;
    const w = Math.sin(f * Math.PI * waves) * amp * Math.sin(f * Math.PI);
    pts.push([+(a[0] + dx * f + nx * w).toFixed(6), +(a[1] + dy * f + ny * w).toFixed(6)]);
  }
  return pts;
}

const BASE_W = [-113.1015, 47.1893], BASE_E = [-113.0975, 47.1891];
const PEAK_W = [-113.1175, 47.2108], PEAK_E = [-113.0835, 47.2098];
const KIDS_BOT = [-113.1085, 47.1912], KIDS_TOP = [-113.1112, 47.1968];

const LIFTS = {
  express: { name: 'Juniper Express', aerialway: 'chair_lift', coords: [BASE_W, PEAK_W] },
  gondola: { name: 'Ridge Gondola', aerialway: 'gondola', coords: [BASE_E, PEAK_E] },
  bear: { name: 'Little Bear', aerialway: 'chair_lift', coords: [KIDS_BOT, KIDS_TOP] },
};
const RUNS = {
  whiskey: { name: 'Whiskey Jack', difficulty: 'advanced', coords: curve(PEAK_W, [-113.1135, 47.1902], 0.0028, 3) },
  longshot: { name: 'Long Shot', difficulty: 'intermediate', coords: curve(PEAK_W, BASE_W, -0.0032, 2) },
  lodgepole: { name: 'Lodgepole', difficulty: 'easy', coords: curve([-113.1165, 47.2101], [-113.1045, 47.1897], 0.0045, 4, 32) },
  thunder: { name: 'Thunder Bowl', difficulty: 'expert', coords: curve(PEAK_E, [-113.0862, 47.1935], 0.0016, 2) },
  kestrel: { name: 'Kestrel', difficulty: 'intermediate', coords: curve(PEAK_E, BASE_E, 0.0035, 3) },
  sunday: { name: 'Sunday Stroll', difficulty: 'easy', coords: curve([-113.0848, 47.2092], [-113.0955, 47.1895], -0.005, 3, 32) },
  glades: { name: 'Ptarmigan Glades', difficulty: 'freeride', coords: curve([-113.1005, 47.2116], [-113.0998, 47.1960], 0.0012, 5) },
  bunny: { name: 'Bunny Hop', difficulty: 'novice', coords: curve(KIDS_TOP, KIDS_BOT, 0.0009, 2) },
  // Connector from the bottom of Thunder Bowl back to the base.
  catwalk: { name: 'Lower Catwalk', difficulty: 'easy', coords: curve([-113.0862, 47.1935], BASE_E, 0.0006, 1, 10) },
  // Connector from the bottom of Whiskey Jack back to the base.
  traverse: { name: 'Elk Traverse', difficulty: 'easy', coords: curve([-113.1135, 47.1902], BASE_W, -0.0004, 1, 10) },
};

const BOUNDARY = [[
  [-113.1265, 47.1866], [-113.1102, 47.1849], [-113.0921, 47.1858], [-113.0776, 47.1890],
  [-113.0742, 47.1995], [-113.0768, 47.2112], [-113.0882, 47.2158], [-113.1031, 47.2149],
  [-113.1188, 47.2165], [-113.1297, 47.2083], [-113.1318, 47.1962], [-113.1265, 47.1866],
]];

const fc = (features) => ({ type: 'FeatureCollection', features });
const boundaryGeo = fc([{ type: 'Feature', properties: { name: 'Juniper Ridge' }, geometry: { type: 'Polygon', coordinates: BOUNDARY } }]);
let osm = 100000;
// Shaped like the pipeline's runs.geojson (contract 0.2.2): lines and areas,
// `piste:difficulty` plus a `difficulty` copy, `piste:type`.
const runFeature = (name, difficulty, geometry, type = 'downhill', rel = false) => ({
  type: 'Feature',
  properties: { osm_id: `${rel ? 'relation' : 'way'}/${osm++}`, name, 'piste:type': type, 'piste:difficulty': difficulty, difficulty },
  geometry,
});
const runsGeo = fc(SCENARIO === 'boundary-only' ? [] : [
  ...Object.values(RUNS).map((r) => runFeature(r.name, r.difficulty, { type: 'LineString', coordinates: r.coords })),
  runFeature('Eagle Bowl', 'expert', { type: 'Polygon', coordinates: [[
    [-113.0905, 47.2128], [-113.0868, 47.2126], [-113.0846, 47.2072], [-113.0866, 47.2018], [-113.0905, 47.2022], [-113.0922, 47.2075], [-113.0905, 47.2128],
  ]] }, 'downhill', true),
  runFeature('Valley Loop', 'easy', { type: 'LineString', coordinates: curve([-113.1240, 47.1880], [-113.1250, 47.2040], 0.0018, 3) }, 'nordic'),
]);
const liftsGeo = fc(SCENARIO === 'boundary-only' ? [] : Object.values(LIFTS).map((l) => ({
  type: 'Feature', properties: { osm_id: `way/${osm++}`, name: l.name, aerialway: l.aerialway }, geometry: { type: 'LineString', coordinates: l.coords },
})));

const tiles = SCENARIO === '3d'
  ? buildMockTiles({ bounds: [-113.1318, 47.1849, -113.0742, 47.2165], center: [-113.103, 47.2007], peaks: [[...PEAK_W, 520], [...PEAK_E, 480], [-113.1003, 47.2122, 300]] })
  : null;

const pkgFiles = {
  boundary: JSON.stringify(boundaryGeo),
  runs: JSON.stringify(runsGeo),
  lifts: JSON.stringify(liftsGeo),
};

// ---------------------------------------------------------------- riders
const RIDERS = [
  { id: 'a0000000-0000-4000-8000-000000000001', name: 'Maya', color: '#e5484d', avatar_url: null, media_public: true },
  { id: 'a0000000-0000-4000-8000-000000000002', name: 'Theo', color: '#3e63dd', avatar_url: '/dev/avatars/theo.svg', media_public: true },
  { id: 'a0000000-0000-4000-8000-000000000003', name: 'Jun', color: '#30a46c', avatar_url: null, media_public: false },
  { id: 'a0000000-0000-4000-8000-000000000004', name: 'Ava', color: '#f76b15', avatar_url: null, media_public: true },
  { id: 'a0000000-0000-4000-8000-000000000005', name: 'Leo', color: '#8e4ec6', avatar_url: null, media_public: true },
];

function polyLen(c) {
  const seg = [];
  let total = 0;
  for (let i = 1; i < c.length; i++) {
    const dx = (c[i][0] - c[i - 1][0]) * 111320 * Math.cos((c[i][1] * Math.PI) / 180);
    const dy = (c[i][1] - c[i - 1][1]) * 110540;
    const d = Math.hypot(dx, dy);
    seg.push(d);
    total += d;
  }
  return { seg, total };
}
function along(c, d) {
  const { seg } = polyLen(c);
  for (let i = 0; i < seg.length; i++) {
    if (d <= seg[i]) {
      const f = seg[i] ? d / seg[i] : 0;
      return [c[i][0] + (c[i + 1][0] - c[i][0]) * f, c[i][1] + (c[i + 1][1] - c[i][1]) * f];
    }
    d -= seg[i];
  }
  return c[c.length - 1];
}

// A loop is a list of legs; each leg is a line ridden at a speed.
function leg(coords, speed) { return { coords, speed, len: polyLen(coords).total, dur: (polyLen(coords).total / speed) * 1000 }; }
const LOOPS = {
  // Maya: Express up, Whiskey Jack + traverse down, Express up, Long Shot down.
  [RIDERS[0].id]: [leg(LIFTS.express.coords, 5), leg(RUNS.whiskey.coords, 13), leg(RUNS.traverse.coords, 9), leg(LIFTS.express.coords, 5), leg(RUNS.longshot.coords, 11)],
  // Theo: Gondola up, Thunder Bowl + catwalk, Gondola up, Kestrel.
  [RIDERS[1].id]: [leg(LIFTS.gondola.coords, 6), leg(RUNS.thunder.coords, 15), leg(RUNS.catwalk.coords, 8), leg(LIFTS.gondola.coords, 6), leg(RUNS.kestrel.coords, 14)],
  // Jun: Gondola up, Sunday Stroll.
  [RIDERS[2].id]: [leg(LIFTS.gondola.coords, 6), leg(RUNS.sunday.coords, 8)],
  // Ava: Express up, Lodgepole.
  [RIDERS[3].id]: [leg(LIFTS.express.coords, 5), leg(RUNS.lodgepole.coords, 9)],
  // Leo: Little Bear laps.
  [RIDERS[4].id]: [leg(LIFTS.bear.coords, 2.5), leg(RUNS.bunny.coords, 4)],
};
const OFFSET = { [RIDERS[0].id]: 0, [RIDERS[1].id]: 410_000, [RIDERS[2].id]: 90_000, [RIDERS[3].id]: 250_000, [RIDERS[4].id]: 30_000 };

const START = Date.now();
const dayStart = START - 3 * 3600_000; // everyone started three hours ago
// When each rider's tracker went quiet (null = still riding).
const STOP_AT = {
  [RIDERS[2].id]: START - 9 * 60_000, // Jun paused 9 min ago, still pinging
  [RIDERS[3].id]: START - 26 * 60_000, // Ava's phone went quiet 26 min ago
};
const PAUSED = new Set([RIDERS[2].id]);
const STALE = new Set([RIDERS[3].id]);

function posAt(riderId, t) {
  const loop = LOOPS[riderId];
  const cycle = loop.reduce((s, l) => s + l.dur, 0);
  const stop = STOP_AT[riderId];
  const tt = stop && t > stop ? stop : t;
  let x = ((tt - dayStart + OFFSET[riderId]) % cycle + cycle) % cycle;
  for (const l of loop) {
    if (x <= l.dur) {
      const [lon, lat] = along(l.coords, (x / l.dur) * l.len);
      const moving = !(stop && t > stop);
      return { lon, lat, spd: moving ? l.speed * (0.85 + 0.3 * Math.abs(Math.sin(t / 7000))) : 0 };
    }
    x -= l.dur;
  }
}

function point(riderId, t) {
  const p = posAt(riderId, t);
  // Riders wander a little off the mapped line, like real GPS tracks do.
  const k = RIDERS.findIndex((r) => r.id === riderId) + 1;
  const tt = Math.min(t, STOP_AT[riderId] ?? t);
  const dLon = Math.sin(tt / 41000 + k * 1.7) * 0.00016 + Math.sin(tt / 9000 + k) * 0.00004;
  const dLat = Math.cos(tt / 53000 + k * 2.3) * 0.0001 + Math.sin(tt / 7000 + k * 3) * 0.00003;
  const lat = p.lat + dLat, lon = p.lon + dLon;
  return { t, lat: +lat.toFixed(6), lon: +lon.toFixed(6), alt: altAt(lat), spd: +p.spd.toFixed(2), acc: 5 };
}

function battery(riderId, t) {
  const base = { 0: 92, 1: 61, 2: 88, 3: 22, 4: 77 }[RIDERS.findIndex((r) => r.id === riderId)];
  return Math.max(1, Math.round(base - ((t - dayStart) / 3600_000) * 6));
}

function lastSeen(riderId, now = Date.now()) {
  const stop = STOP_AT[riderId];
  const stale = STALE.has(riderId);
  const t = stale ? stop : now;
  const batt = battery(riderId, t);
  return {
    rider_id: riderId,
    t,
    state: PAUSED.has(riderId) ? 'paused' : 'riding',
    low_power: batt <= 20 || undefined,
    batt,
    stale,
    fix: point(riderId, stale ? stop : Math.min(now, stop ?? now)),
  };
}

function trackFor(riderId, from, to, step = 3000) {
  const tr = { rider_id: riderId, t: [], lat: [], lon: [], alt: [], spd: [], src: [] };
  const end = Math.min(to, STOP_AT[riderId] ?? to);
  for (let t = Math.ceil(from / step) * step; t <= end; t += step) {
    const p = point(riderId, t);
    tr.t.push(t); tr.lat.push(p.lat); tr.lon.push(p.lon); tr.alt.push(p.alt); tr.spd.push(p.spd); tr.src.push(0);
  }
  return tr;
}

// ---------------------------------------------------------------- trip + day
function localDate(ms, tz = TZ) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
}
function addDays(date, n) {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const resort = { id: RESORT_ID, name: 'Juniper Ridge', timezone: TZ, lifts_close: '16:00', buffer_m: 200, package_version: 'dev-1' };
function trip() {
  const today = localDate(Date.now());
  return { id: TRIP_ID, group_id: GROUP_ID, resort, start_date: addDays(today, -1), end_date: addDays(today, 3), status: 'current' };
}
const group = { id: GROUP_ID, name: 'The Test Crew', riders: RIDERS };

function stats(riderId) {
  const n = RIDERS.findIndex((r) => r.id === riderId);
  return { rider_id: riderId, vertical_m: 2400 + n * 310, distance_m: 21000 + n * 1800, top_speed_mps: 16 + n, run_count: 7 + n, named_runs: ['Long Shot', 'Kestrel'], biggest_air_ms: n === 1 ? 640 : null };
}

function day(date, since) {
  const now = Date.now();
  const t = trip();
  const today = localDate(now);
  const isToday = date === today;
  const from = since ? Number(since) : dayStart;
  const tracks = isToday ? RIDERS.map((r) => trackFor(r.id, from + 1, now)).filter((tr) => tr.t.length) : [];
  return {
    trip: t,
    date,
    cursor: String(now),
    riders: RIDERS,
    tracks,
    segments: [],
    events: [],
    media: [],
    ...(since ? { removed_media: [] } : {}),
    messages: [],
    stats: isToday ? RIDERS.map((r) => stats(r.id)) : [],
    ...(isToday ? { last_seen: RIDERS.map((r) => lastSeen(r.id, now)) } : {}),
    processed_until: now - 15 * 60_000,
    media_zip_url: null,
  };
}

// ---------------------------------------------------------------- http
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.pbf': 'application/x-protobuf', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.geojson': 'application/geo+json' };

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
const err = (res, code, error, message) => json(res, code, { error, message });

const AVATAR = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#9ec5ff"/><stop offset="1" stop-color="#e8f1ff"/></linearGradient></defs><rect width="96" height="96" fill="url(#g)"/><path d="M0 78 L30 40 L46 58 L62 34 L96 76 L96 96 L0 96Z" fill="#fff"/><path d="M30 40 L38 50 L34 50 L30 46 L26 52Z M62 34 L70 46 L64 44 L60 48 L56 42Z" fill="#c9d6e8"/><circle cx="72" cy="22" r="9" fill="#ffd36e"/></svg>`;

const clients = new Set();
function send(res, type, data) {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
}

const PROXY = process.env.MOCK_PROXY ? new URL(process.env.MOCK_PROXY) : null;
function proxy(req, res) {
  const up = httpRequest({ host: PROXY.hostname, port: PROXY.port || 80, path: req.url, method: req.method, headers: { ...req.headers, host: PROXY.host } }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  res.on('close', () => up.destroy());
  req.pipe(up);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  if (PROXY && (p.startsWith('/api/') || p.startsWith('/packages/'))) return proxy(req, res);
  try {
    if (p === '/api/health') return json(res, 200, { ok: true, version: '0.2.2' });
    if (p === '/api/group') return json(res, 200, group);
    if (p === '/api/trips') return json(res, 200, { trips: [trip()] });
    if (p === '/api/me') {
      if (!req.headers.authorization) return err(res, 401, 'unauthorized', 'no token');
      return json(res, 200, { rider: RIDERS[0], device_id: 'd0000000-0000-4000-8000-000000000001', platform: 'web', group });
    }
    if (p === `/api/resorts/${RESORT_ID}/package`) {
      const files = {};
      for (const [k, body] of Object.entries(pkgFiles)) {
        files[k] = { url: `/packages/${RESORT_ID}/${k}.geojson?v=dev-1`, bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex') };
      }
      if (tiles) {
        for (const k of ['terrain', 'imagery']) {
          files[k] = {
            url: `/packages/${RESORT_ID}/${k}.pmtiles?v=dev-1`, bytes: tiles[k].length, sha256: createHash('sha256').update(tiles[k]).digest('hex'),
            tile_size: 256, minzoom: 10, maxzoom: k === 'terrain' ? 13 : 14, ...(k === 'terrain' ? { encoding: 'mapbox' } : {}),
          };
        }
      }
      return json(res, 200, {
        resort, version: 'dev-1', built_at: START,
        bbox: [-113.1318, 47.1849, -113.0742, 47.2165], center: [-113.103, 47.2007],
        files, attribution: ['© OpenStreetMap contributors'],
      });
    }
    let m = p.match(/^\/packages\/([^/]+)\/(terrain|imagery)\.pmtiles$/);
    if (m && tiles && m[1] === RESORT_ID) return sendRange(req, res, tiles[m[2]]);
    m = p.match(/^\/packages\/([^/]+)\/(boundary|runs|lifts)\.geojson$/);
    if (m && m[1] === RESORT_ID) {
      res.writeHead(200, { 'content-type': 'application/geo+json', 'cache-control': 'public, max-age=60' });
      return res.end(pkgFiles[m[2]]);
    }
    m = p.match(/^\/api\/trips\/([^/]+)\/days\/(\d{4}-\d{2}-\d{2})$/);
    if (m) {
      if (m[1] !== TRIP_ID) return err(res, 404, 'not_found', 'no such trip');
      return json(res, 200, day(m[2], url.searchParams.get('since')));
    }
    if (p === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      send(res, 'snapshot', { server_time: Date.now(), trip: trip(), riders: RIDERS, last_seen: RIDERS.map((r) => lastSeen(r.id)) });
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (p === '/dev/avatars/theo.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      return res.end(AVATAR);
    }
    if (p.startsWith('/api/')) return err(res, 404, 'not_found', 'not in the mock');
    return serveStatic(p, res);
  } catch (e) {
    console.error(e);
    err(res, 500, 'server_error', String(e));
  }
});

function sendRange(req, res, buf) {
  const r = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const head = { 'content-type': 'application/vnd.pmtiles', 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=60' };
  if (!r) { res.writeHead(200, { ...head, 'content-length': buf.length }); return res.end(buf); }
  const start = +r[1];
  const end = Math.min(r[2] ? +r[2] : buf.length - 1, buf.length - 1);
  if (start >= buf.length) { res.writeHead(416, { 'content-range': `bytes */${buf.length}` }); return res.end(); }
  res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${buf.length}`, 'content-length': end - start + 1 });
  res.end(buf.subarray(start, end + 1));
}

async function serveStatic(p, res) {
  const rel = normalize(decodeURIComponent(p)).replace(/^(\.\.[/\\])+/, '');
  let file = join(DIST, rel);
  try {
    if (!(await stat(file)).isFile()) throw new Error('dir');
  } catch {
    file = join(DIST, 'index.html'); // SPA fallback
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Run `npm run build` first, or use `npm run dev` for the hot-reload server.');
  }
}

// Live pings: riding riders every PING_MS, the paused one every 45 s.
let tick = 0;
setInterval(() => {
  tick++;
  const now = Date.now();
  for (const r of RIDERS) {
    if (STALE.has(r.id)) continue;
    if (PAUSED.has(r.id) && tick % Math.round(45000 / PING_MS) !== 0) continue;
    const ping = lastSeen(r.id, now);
    for (const c of clients) send(c, 'ping', { ping });
  }
}, PING_MS);
setInterval(() => { for (const c of clients) c.write(': keepalive\n\n'); }, 20_000);
// Late data now and then, so the map tops up the day.
setInterval(() => {
  const r = RIDERS[Math.floor(Math.random() * 2)];
  for (const c of clients) send(c, 'day_updated', { trip_id: TRIP_ID, date: localDate(Date.now()), rider_id: r.id });
}, Number(process.env.MOCK_DAY_UPDATED_MS || 30_000));

server.listen(PORT, () => console.log(`mock Corduroy server on http://localhost:${PORT} (${SCENARIO})`));
