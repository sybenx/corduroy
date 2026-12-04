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
/** "Hide closed runs" in the map menu: closed runs are left off the map. */
let hideClosed = false;

/** Hide or show closed runs (the runs as last decorated are redrawn). */
export function setHideClosed(map: MLMap, on: boolean) {
  if (hideClosed === on) return;
  hideClosed = on;
  if (current && baseResort === current.resortId) applyStatus(map, current.resortId, current.status);
}

/** The package's run or lift with this OSM id, as loaded. */
export function baseFeature(kind: 'run' | 'lift', osmId: string): GeoJSON.Feature | null {
  const fc = kind === 'run' ? baseRuns : baseLifts;
  return fc?.features.find((f) => String(f.properties?.osm_id ?? '') === osmId) ?? null;
}

/** Every lift of the shown resort, as loaded. */
export function baseLiftFeatures(): GeoJSON.Feature[] {
  return baseLifts?.features ?? [];
}

/** Run status (open, groomed) and lift status for one OSM id, from the last shared status. */
export function runStatusOf(osmId: string | null): { open: boolean; groomed: boolean } | null {
  const st = current?.status;
  if (!st || !osmId) return null;
  const r = st.runs.find((x) => x.osm_ids.includes(osmId));
  return r ? { open: r.open, groomed: !!r.groomed } : null;
}
export function liftStatusOf(osmId: string | null): string | null {
  const st = current?.status;
  if (!st || !osmId) return null;
  return st.lifts.find((x) => x.osm_ids.includes(osmId))?.status ?? null;
}

/** A resort's runs and lifts as loaded, returned with any status that came first (one setData each). */
export function setBase(resortId: string, runs: GeoJSON.FeatureCollection, lifts: GeoJSON.FeatureCollection) {
  baseRuns = runs;
  baseLifts = lifts;
  baseResort = resortId;
  if (current?.resortId !== resortId) current = null;
  return decorate(current?.status ?? null);
}

/** Draw the runs and lifts again as they are now (turned downhill, say), with the status they have. */
export function redrawBase(map: MLMap, resortId: string) {
  if (!baseRuns || !baseLifts || resortId !== baseResort) return;
  const { runs, lifts } = decorate(current?.resortId === resortId ? current.status : null);
  (map.getSource('runs') as GeoJSONSource | undefined)?.setData(runs);
  (map.getSource('lifts') as GeoJSONSource | undefined)?.setData(lifts);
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
  const { runs, lifts } = decorate(status);
  (map.getSource('runs') as GeoJSONSource | undefined)?.setData(runs);
  (map.getSource('lifts') as GeoJSONSource | undefined)?.setData(lifts);
}

function decorate(status: ResortStatus | null): { runs: GeoJSON.FeatureCollection; lifts: GeoJSON.FeatureCollection } {
  const empty: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
  if (!baseRuns || !baseLifts) return { runs: empty, lifts: empty };
  if (!status) return { runs: baseRuns, lifts: baseLifts };
  const keep = (f: { properties?: { closed?: boolean } | null }) => !(hideClosed && f.properties?.closed);
  const runState = new Map<string, { open: boolean; groomed: boolean }>();
  const liftState = new Map<string, string>();
  for (const r of status.runs) for (const id of r.osm_ids) runState.set(id, { open: r.open, groomed: !!r.groomed });
  for (const l of status.lifts) for (const id of l.osm_ids) liftState.set(id, l.status);
  return {
    runs: {
      type: 'FeatureCollection',
      features: baseRuns.features.map((f) => {
        const st = runState.get(String(f.properties?.osm_id ?? ''));
        return st ? { ...f, properties: { ...f.properties, closed: !st.open, groomed: st.open && st.groomed } } : f;
      }).filter(keep),
    },
    lifts: {
      type: 'FeatureCollection',
      features: baseLifts.features.map((f) => {
        const st = liftState.get(String(f.properties?.osm_id ?? ''));
        return st ? { ...f, properties: { ...f.properties, lstatus: st } } : f;
      }),
    },
  };
}
