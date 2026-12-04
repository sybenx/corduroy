// Contour lines for the Snow map, made off the main thread from the resort's
// Terrain-RGB tiles (the same PMTiles archive as the 3D terrain, so the saved
// package covers them with no signal). Uses maplibre-contour's tile manager.
// Also answers heights at points (which way runs and lifts go, which way the
// mountain faces) from the same decoded tiles.
import mlcontour from 'maplibre-contour';
import { PMTiles } from 'pmtiles';

type Init = { type: 'init'; url: string; encoding: 'mapbox' | 'terrarium' };
type Tile = { type: 'tile'; id: number; z: number; x: number; y: number; levels: number[]; multiplier: number };
type Cancel = { type: 'cancel'; id: number };
/** Heights in meters at points (lon, lat pairs), read at zoom `z` or the nearest lower zoom the archive has. */
type Heights = { type: 'heights'; id: number; z: number; pts: Float64Array };

let manager: InstanceType<typeof mlcontour.LocalDemManager> | null = null;
let zoomRange: [number, number] = [0, 0];
let ready: Promise<void> | null = null;
const aborts = new Map<number, AbortController>();

function init(m: Init) {
  const pm = new PMTiles(m.url);
  ready = pm.getHeader().then((h) => {
    zoomRange = [h.minZoom, h.maxZoom];
    manager = new mlcontour.LocalDemManager({
      demUrlPattern: '{z}/{x}/{y}',
      cacheSize: 120,
      encoding: m.encoding,
      maxzoom: h.maxZoom,
      minzoom: h.minZoom,
      sparse: true,
      timeoutMs: 30_000,
      getTile: async (url: string, ac: AbortController) => {
        const [z, x, y] = url.split('/').map(Number);
        const r = await pm.getZxy(z, x, y, ac.signal);
        if (!r) throw Object.assign(new Error('no tile'), { status: 404 });
        return { data: new Blob([r.data]) };
      },
    } as ConstructorParameters<typeof mlcontour.LocalDemManager>[0]);
  });
}

type Dem = { width: number; height: number; data: Float32Array };

/** Heights at points: tiles fetched once per request, bilinear between pixel centers. */
async function heights(m: Heights, ac: AbortController): Promise<Float32Array> {
  const mgr = manager!;
  const out = new Float32Array(m.pts.length / 2).fill(NaN);
  const tiles = new Map<string, Promise<Dem | null>>();
  const tile = (z: number, x: number, y: number): Promise<Dem | null> => {
    const k = `${z}/${x}/${y}`;
    let p = tiles.get(k);
    if (!p) {
      p = mgr.fetchAndParseTile(z, x, y, ac).then((d) => d as Dem, () => null);
      tiles.set(k, p);
    }
    return p;
  };
  const zTop = Math.max(zoomRange[0], Math.min(m.z, zoomRange[1]));
  await Promise.all(Array.from({ length: out.length }, async (_, i) => {
    const lon = m.pts[i * 2], lat = m.pts[i * 2 + 1];
    // Web Mercator, 0..1 across the world.
    const mx = (lon + 180) / 360;
    const s = Math.sin((lat * Math.PI) / 180);
    const my = 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
    for (let z = zTop; z >= zoomRange[0]; z--) {
      const n = 1 << z;
      const tx = Math.floor(mx * n), ty = Math.floor(my * n);
      if (tx < 0 || ty < 0 || tx >= n || ty >= n) return;
      const d = await tile(z, tx, ty);
      if (!d) continue;
      // Pixel coordinates, values taken at pixel centers.
      const px = (mx * n - tx) * d.width - 0.5, py = (my * n - ty) * d.height - 0.5;
      const x0 = Math.max(0, Math.min(d.width - 1, Math.floor(px))), y0 = Math.max(0, Math.min(d.height - 1, Math.floor(py)));
      const x1 = Math.min(d.width - 1, x0 + 1), y1 = Math.min(d.height - 1, y0 + 1);
      const fx = Math.max(0, Math.min(1, px - x0)), fy = Math.max(0, Math.min(1, py - y0));
      const g = (x: number, y: number) => d.data[y * d.width + x];
      out[i] = (g(x0, y0) * (1 - fx) + g(x1, y0) * fx) * (1 - fy) + (g(x0, y1) * (1 - fx) + g(x1, y1) * fx) * fy;
      return;
    }
  }));
  return out;
}

self.onmessage = async (e: MessageEvent<Init | Tile | Cancel | Heights>) => {
  const m = e.data;
  if (m.type === 'init') { init(m); return; }
  if (m.type === 'cancel') { aborts.get(m.id)?.abort(); aborts.delete(m.id); return; }
  if (m.type === 'heights') {
    const ac = new AbortController();
    aborts.set(m.id, ac);
    try {
      await ready;
      if (!manager) throw new Error('not ready');
      const h = await heights(m, ac);
      (self as unknown as Worker).postMessage({ id: m.id, buf: h.buffer }, [h.buffer]);
    } catch (err) {
      (self as unknown as Worker).postMessage({ id: m.id, error: String(err) });
    } finally {
      aborts.delete(m.id);
    }
    return;
  }
  const ac = new AbortController();
  aborts.set(m.id, ac);
  try {
    await ready;
    if (!manager) throw new Error('not ready');
    const tile = await manager.fetchContourTile(m.z, m.x, m.y, {
      levels: m.levels, multiplier: m.multiplier, overzoom: 1,
      contourLayer: 'contours', elevationKey: 'ele', levelKey: 'level', extent: 4096, buffer: 1,
    }, ac);
    (self as unknown as Worker).postMessage({ id: m.id, buf: tile.arrayBuffer }, [tile.arrayBuffer]);
  } catch (err) {
    (self as unknown as Worker).postMessage({ id: m.id, error: String(err) });
  } finally {
    aborts.delete(m.id);
  }
};
