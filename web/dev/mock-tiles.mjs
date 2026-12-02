// Synthetic terrain and imagery for the mock resort, as real PMTiles v3
// archives built in memory, so the map's 3D path can be exercised without
// the pipeline. Terrain is Terrain-RGB PNG; imagery is a stylized PNG.
import { deflateSync, crc32 } from 'node:zlib';
import { zxyToTileId } from 'pmtiles';

// ---------------------------------------------------------------- png
function png(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---------------------------------------------------------------- pmtiles
function varints(nums) {
  const out = [];
  for (let n of nums) {
    while (n > 127) { out.push((n % 128) | 128); n = Math.floor(n / 128); }
    out.push(n);
  }
  return out;
}

function pmtiles(tiles, { minZoom, maxZoom, bounds, center }) {
  // tiles: [{z,x,y,data}]
  const entries = tiles.map((t) => ({ id: zxyToTileId(t.z, t.x, t.y), data: t.data })).sort((a, b) => a.id - b.id);
  let offset = 0;
  const ids = [], runs = [], lens = [], offs = [];
  let prevId = 0;
  entries.forEach((e, i) => {
    ids.push(e.id - prevId); prevId = e.id;
    runs.push(1); lens.push(e.data.length);
    offs.push(i > 0 ? 0 : offset + 1); // 0 = right after the previous tile
    e.offset = offset; offset += e.data.length;
  });
  const dir = Buffer.from(varints([entries.length, ...ids, ...runs, ...lens, ...offs]));
  const meta = Buffer.from(JSON.stringify({ name: 'mock', attribution: 'Made-up test terrain' }));
  const data = Buffer.concat(entries.map((e) => e.data));
  const h = Buffer.alloc(127);
  h.write('PMTiles', 0); h[7] = 3;
  const u64 = (pos, v) => { h.writeUInt32LE(v % 2 ** 32, pos); h.writeUInt32LE(Math.floor(v / 2 ** 32), pos + 4); };
  const rootOff = 127, metaOff = rootOff + dir.length, dataOff = metaOff + meta.length;
  u64(8, rootOff); u64(16, dir.length);
  u64(24, metaOff); u64(32, meta.length);
  u64(40, dataOff); u64(48, 0);
  u64(56, dataOff); u64(64, data.length);
  u64(72, entries.length); u64(80, entries.length); u64(88, entries.length);
  h[96] = 1; // clustered
  h[97] = 1; // internal compression: none
  h[98] = 1; // tile compression: none
  h[99] = 2; // png
  h[100] = minZoom; h[101] = maxZoom;
  h.writeInt32LE(Math.round(bounds[0] * 1e7), 102); h.writeInt32LE(Math.round(bounds[1] * 1e7), 106);
  h.writeInt32LE(Math.round(bounds[2] * 1e7), 110); h.writeInt32LE(Math.round(bounds[3] * 1e7), 114);
  h[118] = minZoom;
  h.writeInt32LE(Math.round(center[0] * 1e7), 119); h.writeInt32LE(Math.round(center[1] * 1e7), 123);
  return Buffer.concat([h, dir, meta, data]);
}

// ---------------------------------------------------------------- tiles
const lon2x = (lon, z) => ((lon + 180) / 360) * 2 ** z;
const lat2y = (lat, z) => ((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z;
const x2lon = (x, z) => (x / 2 ** z) * 360 - 180;
const y2lat = (y, z) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;

function tilesFor(bounds, minZoom, maxZoom, render) {
  const out = [];
  for (let z = minZoom; z <= maxZoom; z++) {
    const x0 = Math.floor(lon2x(bounds[0], z)), x1 = Math.floor(lon2x(bounds[2], z));
    const y0 = Math.floor(lat2y(bounds[3], z)), y1 = Math.floor(lat2y(bounds[1], z));
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const N = 256;
        const rgb = Buffer.alloc(N * N * 3);
        for (let py = 0; py < N; py++) {
          const lat = y2lat(y + (py + 0.5) / N, z);
          for (let px = 0; px < N; px++) {
            const lon = x2lon(x + (px + 0.5) / N, z);
            const [r, g, b] = render(lon, lat);
            const i = (py * N + px) * 3;
            rgb[i] = r; rgb[i + 1] = g; rgb[i + 2] = b;
          }
        }
        out.push({ z, x, y, data: png(N, N, rgb) });
      }
    }
  }
  return out;
}

/** Build terrain and imagery archives around the given peaks. */
export function buildMockTiles({ bounds, center, peaks, base = 1850 }) {
  const pad = 0.03;
  const b = [bounds[0] - pad, bounds[1] - pad, bounds[2] + pad, bounds[3] + pad];
  const elev = (lon, lat) => {
    let h = base;
    // A ridge rising to the north, plus the peaks and some ripples.
    h += 600 / (1 + Math.exp(-(lat - (center[1] + 0.006)) * 260));
    for (const [plon, plat, ph] of peaks) {
      const d2 = ((lon - plon) * 0.68) ** 2 + (lat - plat) ** 2;
      h += ph * Math.exp(-d2 / 0.00009);
    }
    return h + 30 * Math.sin(lon * 420) * Math.cos(lat * 380);
  };
  const terrainRender = (lon, lat) => {
    const v = Math.max(0, Math.round((elev(lon, lat) + 10000) * 10));
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  };
  const imageryRender = (lon, lat) => {
    // Snow with soft slope shading, and forest patches below the tree line.
    const h = elev(lon, lat);
    const dx = elev(lon + 0.0003, lat) - elev(lon - 0.0003, lat);
    const dy = elev(lon, lat + 0.0002) - elev(lon, lat - 0.0002);
    const shade = Math.max(0.62, Math.min(1.04, 0.93 - dx * 0.0022 + dy * 0.0016));
    const n = 0.6 * Math.sin(lon * 310 + 1) * Math.cos(lat * 420) + 0.4 * Math.sin(lon * 760 - lat * 520);
    const below = Math.max(0, Math.min(1, (2280 - h) / 220));
    const f = Math.max(0, Math.min(1, (n + 0.35) * 1.4)) * below * 0.88;
    const base = [242 + (58 - 242) * f, 245 + (76 - 245) * f, 249 + (64 - 249) * f];
    return base.map((c) => Math.max(0, Math.min(255, Math.round(c * shade))));
  };
  return {
    terrain: pmtiles(tilesFor(b, 10, 13, terrainRender), { minZoom: 10, maxZoom: 13, bounds: b, center }),
    imagery: pmtiles(tilesFor(b, 10, 14, imageryRender), { minZoom: 10, maxZoom: 14, bounds: b, center }),
  };
}
