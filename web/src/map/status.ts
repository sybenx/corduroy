// Run and lift status on the map (contract 0.7): closed runs and lifts faded,
// groomed runs with a corduroy texture, lifts on hold or scheduled with a
// word at their label. The package's GeoJSON is kept as loaded and redrawn
// with status properties whenever a new status arrives.
import type { GeoJSONSource, Map as MLMap } from 'maplibre-gl';
import type { components } from '../generated/api';

export type ResortStatus = components['schemas']['ResortStatus'];

let baseRuns: GeoJSON.FeatureCollection | null = null;
let baseLifts: GeoJSON.FeatureCollection | null = null;
let baseResort: string | null = null;
let current: { resortId: string; status: ResortStatus | null } | null = null;

/** Called when a resort's runs and lifts are loaded; a status that came first is drawn now. */
export function setBase(map: MLMap, resortId: string, runs: GeoJSON.FeatureCollection, lifts: GeoJSON.FeatureCollection) {
  baseRuns = runs;
  baseLifts = lifts;
  baseResort = resortId;
  if (current?.resortId === resortId) applyStatus(map, resortId, current.status);
  else current = null;
}

export function clearBase() {
  baseRuns = null;
  baseLifts = null;
  baseResort = null;
}

/** Draw a resort's status (or none) onto its runs and lifts; kept for later if its map is not up yet. */
export function applyStatus(map: MLMap, resortId: string, status: ResortStatus | null) {
  current = { resortId, status };
  if (!baseRuns || !baseLifts || resortId !== baseResort) return;
  const runState = new Map<string, { open: boolean; groomed: boolean }>();
  const liftState = new Map<string, string>();
  for (const r of status?.runs ?? []) for (const id of r.osm_ids) runState.set(id, { open: r.open, groomed: !!r.groomed });
  for (const l of status?.lifts ?? []) for (const id of l.osm_ids) liftState.set(id, l.status);
  const runs: GeoJSON.FeatureCollection = {
    type: 'FeatureCollection',
    features: baseRuns.features.map((f) => {
      const st = runState.get(String(f.properties?.osm_id ?? ''));
      return st ? { ...f, properties: { ...f.properties, closed: !st.open, groomed: st.open && st.groomed } } : f;
    }),
  };
  const lifts: GeoJSON.FeatureCollection = {
    type: 'FeatureCollection',
    features: baseLifts.features.map((f) => {
      const st = liftState.get(String(f.properties?.osm_id ?? ''));
      return st ? { ...f, properties: { ...f.properties, lstatus: st } } : f;
    }),
  };
  (map.getSource('runs') as GeoJSONSource | undefined)?.setData(runs);
  (map.getSource('lifts') as GeoJSONSource | undefined)?.setData(lifts);
}

