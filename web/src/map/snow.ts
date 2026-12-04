// The looks of the mountain: Satellite (the package's imagery), Snow (no
// imagery: white snow, strong hillshade lit from the northwest, and contour
// lines) and Trail map ('flat': white snow, the woods, runs and lifts with
// arrows down the runs and up the lifts, no shading), plus 3D on or off.
// Remembered per device.
import maplibregl, { type Map as MLMap } from 'maplibre-gl';
import type { ResortPackage } from '../api';
import { changed, state } from '../store';

export type MapLook = 'snow' | 'flat' | 'satellite';

const LOOK_KEY = 'corduroy.mapLook';
const D3_KEY = 'corduroy.3d';

function write(key: string, v: string) {
  try { localStorage.setItem(key, v); } catch { /* fine */ }
}

// ---------------------------------------------------------------- contours

const imperial = (() => {
  try { return (new Intl.Locale(navigator.language || 'en-US') as Intl.Locale & { region?: string }).region === 'US' || navigator.language === 'en'; } catch { return true; }
})();

/** [minor, major] spacing by zoom, in the shown unit. */
function levelsFor(z: number): number[] {
  if (imperial) return z <= 11 ? [400, 2000] : z === 12 ? [200, 1000] : z === 13 ? [100, 500] : [50, 250];
  return z <= 11 ? [100, 500] : z === 12 ? [50, 250] : [20, 100];
}

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, { resolve: (b: ArrayBuffer) => void; reject: (e: Error) => void }>();
let protocolAdded = false;

function contourWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL('./contourWorker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<{ id: number; buf?: ArrayBuffer; error?: string }>) => {
      const p = pending.get(e.data.id);
      if (!p) return;
      pending.delete(e.data.id);
      if (e.data.buf) p.resolve(e.data.buf);
      else p.reject(new Error(e.data.error || 'contours'));
    };
  }
  return worker;
}

function addProtocol() {
  if (protocolAdded) return;
  protocolAdded = true;
  // snowcontour://{z}/{x}/{y}
  maplibregl.addProtocol('snowcontour', (params, abort) => {
    const [z, x, y] = params.url.replace('snowcontour://', '').split('/').map(Number);
    const id = nextId++;
    const w = contourWorker();
    abort.signal.addEventListener('abort', () => { pending.delete(id); w.postMessage({ type: 'cancel', id }); });
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve: (buf) => resolve({ data: buf }), reject });
      w.postMessage({ type: 'tile', id, z, x, y, levels: levelsFor(z), multiplier: imperial ? 3.28084 : 1 });
    });
  });
}

let demReady = false;

/** Heights in meters at points, read from the shown package's elevation tiles
 *  at zoom `z` (or the nearest lower zoom it has). NaN where it has none.
 *  Rejects when the package has no elevation tiles. */
export function heightsAt(pts: [number, number][], z: number): Promise<Float32Array> {
  if (!demReady) return Promise.reject(new Error('no terrain'));
  const id = nextId++;
  const flat = new Float64Array(pts.length * 2);
  pts.forEach((p, i) => { flat[i * 2] = p[0]; flat[i * 2 + 1] = p[1]; });
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: (buf) => resolve(new Float32Array(buf)), reject });
    contourWorker().postMessage({ type: 'heights', id, z, pts: flat }, [flat.buffer]);
  });
}

/** Contour source and layers from this package's elevation tiles. */
export function addContours(map: MLMap, demUrl: string, encoding: 'mapbox' | 'terrarium', maxzoom: number) {
  addProtocol();
  contourWorker().postMessage({ type: 'init', url: demUrl, encoding });
  demReady = true;
  map.addSource('contours', { type: 'vector', tiles: ['snowcontour://{z}/{x}/{y}'], maxzoom: Math.min(15, maxzoom + 2), minzoom: 10 });
  const color = '#5f7391';
  map.addLayer({
    id: 'contours', type: 'line', source: 'contours', 'source-layer': 'contours',
    layout: { 'line-join': 'round', visibility: 'none' },
    paint: {
      'line-color': color,
      'line-opacity': ['match', ['get', 'level'], 1, 0.42, 0.2],
      'line-width': ['interpolate', ['linear'], ['zoom'], 11, ['match', ['get', 'level'], 1, 0.8, 0.4], 15, ['match', ['get', 'level'], 1, 1.4, 0.7]],
    },
  }, 'boundary-glow');
  map.addLayer({
    id: 'contours-label', type: 'symbol', source: 'contours', 'source-layer': 'contours',
    minzoom: 13.5,
    filter: ['>', ['get', 'level'], 0],
    layout: {
      visibility: 'none',
      'symbol-placement': 'line',
      'symbol-spacing': 360,
      'text-field': ['concat', ['number-format', ['get', 'ele'], {}], imperial ? ' ft' : ' m'],
      'text-font': ['inter-500'],
      'text-size': 10,
      'text-max-angle': 25,
      'text-padding': 8,
    },
    paint: { 'text-color': '#56698a', 'text-halo-color': '#ffffff', 'text-halo-width': 1.4 },
  }, 'runs-label');
}

// ---------------------------------------------------------------- trees

const TREE_LAYERS = ['trees-tint', 'trees', 'trees-edge'];
const ARROW_LAYERS = ['runs-arrows', 'lifts-arrows'];

/** Woods for the Snow look, as on a printed trail map: a faint grey-green
 *  tint, a fine stipple and a light edge, under the contours and runs. */
export function addTrees(map: MLMap, trees: GeoJSON.FeatureCollection) {
  treeImage(map);
  removeTrees(map);
  const before = map.getLayer('contours') ? 'contours' : 'boundary-glow';
  map.addSource('trees', { type: 'geojson', data: trees });
  const hidden = { visibility: 'none' as const };
  map.addLayer({ id: 'trees-tint', type: 'fill', source: 'trees', layout: hidden, paint: { 'fill-color': '#b9cbb9', 'fill-opacity': 0.16 } }, before);
  map.addLayer({ id: 'trees', type: 'fill', source: 'trees', layout: hidden, paint: { 'fill-pattern': 'tree-stipple', 'fill-opacity': 0.75 } }, before);
  map.addLayer({
    id: 'trees-edge', type: 'line', source: 'trees', layout: hidden,
    paint: { 'line-color': '#6f8a74', 'line-opacity': 0.28, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 0.4, 16, 0.9] },
  }, before);
}

/** The stipple, added once when the map first loads (see createMap). */
export function treeImage(map: MLMap) {
  if (!map.hasImage('tree-stipple')) {
    // A fine, irregular stipple: a few soft grey-green dots in a 24 px tile.
    const n = 24, c = document.createElement('canvas');
    c.width = c.height = n;
    const g = c.getContext('2d')!;
    const dots: [number, number, number][] = [[3, 4, 1.1], [14, 2, 0.9], [20, 9, 1.1], [8, 12, 1], [17, 17, 0.9], [4, 20, 1.1], [11, 21, 0.8], [22, 22, 0.8], [1, 13, 0.8]];
    g.fillStyle = 'rgba(92, 122, 98, 0.55)';
    for (const [x, y, r] of dots) { g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill(); }
    map.addImage('tree-stipple', g.getImageData(0, 0, n, n), { pixelRatio: 2 });
  }
}

export function removeTrees(map: MLMap) {
  for (const id of TREE_LAYERS) if (map.getLayer(id)) map.removeLayer(id);
  if (map.getSource('trees')) map.removeSource('trees');
}

export function resetContours() {
  demReady = false;
  for (const [id, p] of pending) { p.reject(new Error('reset')); pending.delete(id); }
}

// ---------------------------------------------------------------- applying

/** Paint the map for the chosen look. Safe to call any time after the resort loads. */
export function applyLook(map: MLMap, pkg: ResortPackage | null) {
  const hasImagery = !!pkg?.files.imagery && !!map.getLayer('imagery');
  const look: MapLook = !hasImagery && state.mapLook === 'satellite' ? 'snow' : state.mapLook;
  // Snow and Trail map share the white snow and the woods; Trail map leaves
  // the shading and contours out and shows which way runs and lifts go.
  const white = look !== 'satellite';
  const snow = look === 'snow';
  const vis = (id: string, on: boolean) => { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none'); };
  vis('imagery', !white);
  vis('contours', snow);
  vis('contours-label', snow);
  for (const id of TREE_LAYERS) vis(id, white);
  for (const id of ARROW_LAYERS) vis(id, look === 'flat');
  // Snow: everything white, the shape drawn by light and shadow.
  map.setPaintProperty('bg', 'background-color', white ? '#f2f5f8' : hasImagery ? '#d9dcd6' : '#e8eaed');
  map.setPaintProperty('boundary-fill', 'fill-color', white ? '#fbfcfd' : '#f8f9fa');
  map.setPaintProperty('boundary-fill', 'fill-opacity', white ? (map.getLayer('hillshade') ? 0.35 : 1) : hasImagery ? 0 : 1);
  if (map.getLayer('hillshade')) {
    // Trail map: no shading. The layer stays (at nothing) so the heights
    // keep loading for 3D.
    map.setPaintProperty('hillshade', 'hillshade-exaggeration', look === 'flat' ? 0 : snow ? 0.75 : hasImagery ? 0.2 : 0.45);
    map.setPaintProperty('hillshade', 'hillshade-illumination-direction', 315);
    map.setPaintProperty('hillshade', 'hillshade-shadow-color', snow ? '#6f84a3' : '#4a5466');
    map.setPaintProperty('hillshade', 'hillshade-highlight-color', '#ffffff');
    map.setPaintProperty('hillshade', 'hillshade-accent-color', snow ? '#9fb0c8' : '#8090a8');
  }
  // Runs read a touch stronger on white.
  // Closed runs (run status) stay faint in every look.
  const runOpacity = ['case', ['==', ['get', 'closed'], true], 0.3, white ? 0.9 : 0.75] as never;
  // Only when it changes: a data-driven paint change re-parses the runs.
  for (const id of ['runs', 'runs-freeride']) {
    if (JSON.stringify(map.getPaintProperty(id, 'line-opacity')) !== JSON.stringify(runOpacity)) map.setPaintProperty(id, 'line-opacity', runOpacity);
  }
  state.lookShown = look;
  changed();
}

export function setLook(map: MLMap, pkg: ResortPackage | null, look: MapLook) {
  state.mapLook = look;
  write(LOOK_KEY, look);
  applyLook(map, pkg);
}

export function remember3d(on: boolean) {
  state.want3d = on;
  write(D3_KEY, on ? '1' : '0');
  changed();
}
