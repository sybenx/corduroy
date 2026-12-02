// Rider tracks. Built once per data change as one-minute pieces; moving the
// replay time only changes layer filters and redraws the one piece under it.
import type { GeoJSONSource, ExpressionSpecification, FilterSpecification } from 'maplibre-gl';
import { idxAt, trackAt } from '../replay';
import { isLive, state, viewT } from '../store';
import { map } from './map';

const PIECE_MS = 60_000;
const GAP_MS = 10 * 60_000;

export function drawTracks() {
  const src = map?.getSource('tracks') as GeoJSONSource | undefined;
  if (!src) return;
  const features: GeoJSON.Feature[] = [];
  for (const [id, tr] of state.tracks) {
    const rider = state.riders.get(id);
    if (!rider || tr.t.length < 2) continue;
    let line: [number, number][] = [];
    let t0 = tr.t[0];
    let tLast = t0;
    const flush = () => {
      if (line.length > 1) features.push({ type: 'Feature', properties: { rider: id, color: rider.color, t0, t1: tLast }, geometry: { type: 'LineString', coordinates: line } });
    };
    for (let i = 0; i < tr.t.length; i++) {
      const t = tr.t[i];
      const p: [number, number] = [tr.lon[i], tr.lat[i]];
      if (i > 0 && t - tr.t[i - 1] > GAP_MS) {
        flush();
        line = [p]; t0 = t; tLast = t;
        continue;
      }
      line.push(p);
      tLast = t;
      if (t - t0 >= PIECE_MS && i < tr.t.length - 1) {
        flush();
        // Next piece starts where this one ended, so the line stays joined.
        line = [p]; t0 = t;
      }
    }
    flush();
  }
  src.setData({ type: 'FeatureCollection', features });
  lastT = NaN;
  updateTrackTime();
}

let lastT = NaN;
let lastSel: string | null | undefined;

/** Show tracks up to the map's time; the rest faint. */
export function updateTrackTime() {
  if (!map?.getLayer('tracks')) return;
  const live = isLive() && state.date === state.today;
  const T = live ? 1e15 : viewT();
  if (T !== lastT) {
    lastT = T;
    map.setFilter('tracks', ['<=', ['get', 't1'], T] as FilterSpecification);
    map.setFilter('tracks-casing', ['<=', ['get', 't1'], T] as FilterSpecification);
    map.setFilter('tracks-future', ['>', ['get', 't1'], T] as FilterSpecification);
    const edge: GeoJSON.Feature[] = [];
    if (!live) {
      for (const [id, tr] of state.tracks) {
        const rider = state.riders.get(id);
        if (!rider) continue;
        const i = idxAt(tr.t, T);
        if (i < 0 || i >= tr.t.length - 1) continue;
        // From the start of the piece that holds T up to T.
        let j = i;
        while (j > 0 && T - tr.t[j - 1] <= PIECE_MS && tr.t[j] - tr.t[j - 1] <= GAP_MS) j--;
        const coords: [number, number][] = [];
        for (let k = j; k <= i; k++) coords.push([tr.lon[k], tr.lat[k]]);
        const at = trackAt(tr, T);
        if (at) coords.push([at.lon, at.lat]);
        if (coords.length > 1) edge.push({ type: 'Feature', properties: { rider: id, color: rider.color }, geometry: { type: 'LineString', coordinates: coords } });
      }
    }
    (map.getSource('tracks-edge') as GeoJSONSource).setData({ type: 'FeatureCollection', features: edge });
  }
  if (state.selected !== lastSel) {
    lastSel = state.selected;
    const op = (on: number, off: number) => (state.selected
      ? ['case', ['==', ['get', 'rider'], state.selected], on, off]
      : on) as ExpressionSpecification;
    map.setPaintProperty('tracks', 'line-opacity', op(0.95, 0.25));
    map.setPaintProperty('tracks-casing', 'line-opacity', op(0.9, 0.2));
    map.setPaintProperty('tracks-edge', 'line-opacity', op(0.95, 0.25));
    map.setPaintProperty('tracks-edge-casing', 'line-opacity', op(0.9, 0.2));
    map.setPaintProperty('tracks-future', 'line-opacity', op(0.25, 0.08));
    // Selected rider's pieces on top.
    map.setLayoutProperty('tracks', 'line-sort-key', state.selected ? ['case', ['==', ['get', 'rider'], state.selected], 1, 0] : 0);
  }
}
