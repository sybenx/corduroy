// STUB. The real track-processing module replaces this file at merge time.
// It keeps the exact exported interface so the server builds and runs.

export type Src = 'phone' | 'garmin' | 'owntracks';
export interface ProcPoint { t: number; lat: number; lon: number; alt?: number; p?: number; spd?: number; acc?: number; src: Src }
export interface ProcEvent { t: number; type: 'jump' | 'state'; airtime_ms?: number; state?: 'riding' | 'paused' | 'stopped' }
export interface ResortFeatures { runs: GeoJSON.FeatureCollection; lifts: GeoJSON.FeatureCollection }
export interface ProcSegment { type: 'run' | 'lift' | 'idle'; start: number; end: number; osm_id: string | null; name: string | null; difficulty: string | null; vertical_m: number; distance_m: number; top_speed_mps: number }
export interface ProcStats { vertical_m: number; distance_m: number; top_speed_mps: number; run_count: number; named_runs: string[]; biggest_air_ms: number | null }
export interface ProcResult { merged: ProcPoint[]; segments: ProcSegment[]; stats: ProcStats }

export function processRiderDay(points: ProcPoint[], events: ProcEvent[], features: ResortFeatures | null): ProcResult {
  void events;
  void features;
  const merged = [...points].sort((a, b) => a.t - b.t);
  return {
    merged,
    segments: [],
    stats: { vertical_m: 0, distance_m: 0, top_speed_mps: 0, run_count: 0, named_runs: [], biggest_air_ms: null },
  };
}
