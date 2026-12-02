import maplibregl, { type LngLatBoundsLike, type GeoJSONSource, type Map as MLMap } from 'maplibre-gl';
import { Protocol } from 'pmtiles';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { ResortPackage } from '../api';
import { absUrl } from '../api';
import { state } from '../store';
import { baseStyle } from './style';

let protocolAdded = false;
export let map: MLMap;

export function createMap(container: HTMLElement): MLMap {
  if (!protocolAdded) {
    const protocol = new Protocol();
    maplibregl.addProtocol('pmtiles', protocol.tile);
    protocolAdded = true;
  }
  const glyphs = new URL(import.meta.env.BASE_URL + 'glyphs/{fontstack}/{range}.pbf', location.origin).href
    .replace('%7Bfontstack%7D', '{fontstack}').replace('%7Brange%7D', '{range}');
  map = new maplibregl.Map({
    container,
    style: baseStyle(glyphs),
    center: [0, 20],
    zoom: 1.5,
    attributionControl: false,
    maxPitch: 75,
    pitchWithRotate: true,
    fadeDuration: 150,
  });
  map.touchZoomRotate.enableRotation();
  map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
  return map;
}

export function whenLoaded(): Promise<void> {
  return new Promise((r) => (map.loaded() || map.isStyleLoaded() ? r() : map.once('load', () => r())));
}

type FC = GeoJSON.FeatureCollection;
const emptyFC = (): FC => ({ type: 'FeatureCollection', features: [] });

async function fetchGeo(url: string): Promise<FC> {
  try {
    const res = await fetch(absUrl(url));
    if (!res.ok) return emptyFC();
    const g = await res.json();
    if (g?.type === 'FeatureCollection') return g;
    if (g?.type === 'Feature') return { type: 'FeatureCollection', features: [g] };
    if (g?.type) return { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: g }] };
  } catch { /* fall through */ }
  return emptyFC();
}

export let resortBounds: maplibregl.LngLatBounds | null = null;
export let hasTerrain = false;

function boundsOf(fc: FC): maplibregl.LngLatBounds | null {
  const b = new maplibregl.LngLatBounds();
  let any = false;
  const walk = (c: unknown): void => {
    if (Array.isArray(c) && typeof c[0] === 'number') { b.extend(c as [number, number]); any = true; }
    else if (Array.isArray(c)) c.forEach(walk);
  };
  for (const f of fc.features) if (f.geometry && 'coordinates' in f.geometry) walk(f.geometry.coordinates);
  return any ? b : null;
}

export async function showResort(pkg: ResortPackage) {
  await whenLoaded();
  const [boundary, runs, lifts] = await Promise.all([
    fetchGeo(pkg.files.boundary.url),
    fetchGeo(pkg.files.runs.url),
    fetchGeo(pkg.files.lifts.url),
  ]);
  (map.getSource('boundary') as GeoJSONSource).setData(boundary);
  (map.getSource('runs') as GeoJSONSource).setData(runs);
  (map.getSource('lifts') as GeoJSONSource).setData(lifts);
  const stations: GeoJSON.Feature[] = [];
  for (const f of lifts.features) {
    if (f.geometry?.type === 'LineString' && f.geometry.coordinates.length > 1) {
      const c = f.geometry.coordinates;
      stations.push({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: c[0] } });
      stations.push({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: c[c.length - 1] } });
    }
  }
  (map.getSource('stations') as GeoJSONSource).setData({ type: 'FeatureCollection', features: stations });

  if (pkg.files.imagery) {
    map.addSource('imagery', { type: 'raster', url: 'pmtiles://' + absUrl(pkg.files.imagery.url), tileSize: 256 });
    map.addLayer({ id: 'imagery', type: 'raster', source: 'imagery', paint: { 'raster-saturation': -0.15, 'raster-contrast': 0.05, 'raster-fade-duration': 150 } }, 'boundary-fill');
    map.setPaintProperty('boundary-fill', 'fill-opacity', 0);
    map.setPaintProperty('bg', 'background-color', '#d9dcd6');
  }
  if (pkg.files.terrain) {
    const url = 'pmtiles://' + absUrl(pkg.files.terrain.url);
    map.addSource('terrain', { type: 'raster-dem', url, encoding: 'mapbox', tileSize: 256 });
    // Separate source for hillshade, as MapLibre recommends.
    map.addSource('hillshade', { type: 'raster-dem', url, encoding: 'mapbox', tileSize: 256 });
    map.addLayer({
      id: 'hillshade', type: 'hillshade', source: 'hillshade',
      paint: {
        'hillshade-exaggeration': pkg.files.imagery ? 0.2 : 0.45,
        'hillshade-shadow-color': '#4a5466',
        'hillshade-highlight-color': '#ffffff',
        'hillshade-accent-color': '#8090a8',
      },
    }, 'boundary-glow');
    map.setTerrain({ source: 'terrain', exaggeration: 1.25 });
    map.setSky({ 'sky-color': '#cfe0f3', 'horizon-color': '#eef3f8', 'fog-color': '#eef1f5', 'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.6, 'fog-ground-blend': 0.85, 'atmosphere-blend': 0.6 });
    hasTerrain = true;
  }

  resortBounds = boundsOf(boundary) ?? new maplibregl.LngLatBounds(pkg.bbox.slice(0, 2) as [number, number], pkg.bbox.slice(2, 4) as [number, number]);
  fitResort(false);
}

/** Room the floating UI takes, so fitted things are not hidden under it. */
export function uiPadding() {
  const css = getComputedStyle(document.documentElement);
  const top = parseFloat(css.getPropertyValue('--ui-top')) || 72;
  const bottom = parseFloat(css.getPropertyValue('--ui-bottom')) || 120;
  const wide = window.innerWidth >= 900;
  // On wide screens the rider panel sits on the left.
  const left = wide ? 440 : 16;
  return { top: top + 16, bottom: (wide ? 0 : bottom) + 16, left, right: wide ? 80 : 16 };
}

export function fitResort(animate = true) {
  if (!resortBounds) return;
  map.fitBounds(resortBounds as LngLatBoundsLike, {
    padding: uiPadding(),
    pitch: hasTerrain ? 50 : 0,
    bearing: 0,
    duration: animate ? 900 : 0,
    maxZoom: 16,
  });
}

export function fitPoints(points: [number, number][]) {
  if (!points.length) return;
  if (points.length === 1) {
    map.easeTo({ center: points[0], zoom: Math.max(map.getZoom(), 15), duration: 800, padding: uiPadding() });
    return;
  }
  const b = new maplibregl.LngLatBounds();
  points.forEach((p) => b.extend(p));
  map.fitBounds(b, { padding: uiPadding(), maxZoom: 16, duration: 900 });
}

const GAP_MS = 10 * 60_000;

/** Redraw every rider's track for the open day. */
export function drawTracks() {
  const src = map?.getSource('tracks') as GeoJSONSource | undefined;
  if (!src) return;
  const features: GeoJSON.Feature[] = [];
  for (const [id, tr] of state.tracks) {
    const rider = state.riders.get(id);
    if (!rider || tr.t.length < 2) continue;
    const opacity = state.selected && state.selected !== id ? 0.25 : 0.9;
    let line: [number, number][] = [];
    const flush = () => {
      if (line.length > 1) features.push({ type: 'Feature', properties: { rider: id, color: rider.color, opacity }, geometry: { type: 'LineString', coordinates: line } });
      line = [];
    };
    for (let i = 0; i < tr.t.length; i++) {
      if (i > 0 && tr.t[i] - tr.t[i - 1] > GAP_MS) flush();
      line.push([tr.lon[i], tr.lat[i]]);
    }
    flush();
  }
  // Selected rider on top.
  features.sort((a, b) => (a.properties!.rider === state.selected ? 1 : 0) - (b.properties!.rider === state.selected ? 1 : 0));
  src.setData({ type: 'FeatureCollection', features });
}

/** Center on a spot, keeping it clear of the floating UI. */
export function focusOn(lon: number, lat: number, minZoom?: number, duration = 700) {
  map.easeTo({ center: [lon, lat], zoom: minZoom ? Math.max(map.getZoom(), minZoom) : undefined, padding: uiPadding(), duration });
}
