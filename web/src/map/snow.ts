// The two looks of the mountain: Satellite (the package's imagery) and Snow
// (no imagery: white snow, strong hillshade lit from the northwest, and
// contour lines), plus 3D on or off. Remembered per device.
import maplibregl, { type Map as MLMap } from 'maplibre-gl';
import type { ResortPackage } from '../api';
import { changed, state } from '../store';

export type MapLook = 'snow' | 'satellite';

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

/** Contour source and layers from this package's elevation tiles. */
export function addContours(map: MLMap, demUrl: string, encoding: 'mapbox' | 'terrarium', maxzoom: number) {
  addProtocol();
  contourWorker().postMessage({ type: 'init', url: demUrl, encoding });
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

export function resetContours() {
  for (const [id, p] of pending) { p.reject(new Error('reset')); pending.delete(id); }
}

// ---------------------------------------------------------------- applying

/** Paint the map for the chosen look. Safe to call any time after the resort loads. */
export function applyLook(map: MLMap, pkg: ResortPackage | null) {
  const hasImagery = !!pkg?.files.imagery && !!map.getLayer('imagery');
  const look: MapLook = !hasImagery ? 'snow' : state.mapLook;
  const snow = look === 'snow';
  const vis = (id: string, on: boolean) => { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none'); };
  vis('imagery', !snow);
  vis('contours', snow);
  vis('contours-label', snow);
  // Snow: everything white, the shape drawn by light and shadow.
  map.setPaintProperty('bg', 'background-color', snow ? '#f2f5f8' : hasImagery ? '#d9dcd6' : '#e8eaed');
  map.setPaintProperty('boundary-fill', 'fill-color', snow ? '#fbfcfd' : '#f8f9fa');
  map.setPaintProperty('boundary-fill', 'fill-opacity', snow ? (map.getLayer('hillshade') ? 0.35 : 1) : hasImagery ? 0 : 1);
  if (map.getLayer('hillshade')) {
    map.setPaintProperty('hillshade', 'hillshade-exaggeration', snow ? 0.75 : hasImagery ? 0.2 : 0.45);
    map.setPaintProperty('hillshade', 'hillshade-illumination-direction', 315);
    map.setPaintProperty('hillshade', 'hillshade-shadow-color', snow ? '#6f84a3' : '#4a5466');
    map.setPaintProperty('hillshade', 'hillshade-highlight-color', '#ffffff');
    map.setPaintProperty('hillshade', 'hillshade-accent-color', snow ? '#9fb0c8' : '#8090a8');
  }
  // Runs read a touch stronger on white.
  // Closed runs (run status) stay faint in both looks.
  const runOpacity = ['case', ['==', ['get', 'closed'], true], 0.3, snow ? 0.9 : 0.75] as never;
  map.setPaintProperty('runs', 'line-opacity', runOpacity);
  map.setPaintProperty('runs-freeride', 'line-opacity', runOpacity);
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
