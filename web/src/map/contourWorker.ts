// Contour lines for the Snow map, made off the main thread from the resort's
// Terrain-RGB tiles (the same PMTiles archive as the 3D terrain, so the saved
// package covers them with no signal). Uses maplibre-contour's tile manager.
import mlcontour from 'maplibre-contour';
import { PMTiles } from 'pmtiles';

type Init = { type: 'init'; url: string; encoding: 'mapbox' | 'terrarium' };
type Tile = { type: 'tile'; id: number; z: number; x: number; y: number; levels: number[]; multiplier: number };
type Cancel = { type: 'cancel'; id: number };

let manager: InstanceType<typeof mlcontour.LocalDemManager> | null = null;
let ready: Promise<void> | null = null;
const aborts = new Map<number, AbortController>();

function init(m: Init) {
  const pm = new PMTiles(m.url);
  ready = pm.getHeader().then((h) => {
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

self.onmessage = async (e: MessageEvent<Init | Tile | Cancel>) => {
  const m = e.data;
  if (m.type === 'init') { init(m); return; }
  if (m.type === 'cancel') { aborts.get(m.id)?.abort(); aborts.delete(m.id); return; }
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
