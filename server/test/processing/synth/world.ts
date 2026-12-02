// "Test Peak": a made-up resort with real-looking geometry. Local meters,
// x east and y north of a fictional origin; the base village sits at y ~ 0
// (2500 m), the summit ridge at y ~ 3600 (3450 m), a back bowl falls north
// to 3000 m. Lifts and pistes are drawn the way OSM draws them: lifts from
// bottom to top, pistes downhill, pistes as centerlines except the bowl.

export const ORIGIN = { lat: 39.5, lon: -106.1 };
const R = 6371008.8;
const DEG = Math.PI / 180;

export function toLatLon(x: number, y: number): [number, number] {
  return [ORIGIN.lat + y / (R * DEG), ORIGIN.lon + x / (R * DEG * Math.cos(ORIGIN.lat * DEG))];
}

export type XY = [number, number];

export function terrain(x: number, y: number): number {
  let z: number;
  if (y <= 0) z = 2500 + 0.02 * y;
  else if (y <= 3600) z = 2500 + (950 * (1 - Math.cos((Math.PI * y) / 3600))) / 2;
  else if (y <= 5200) z = 3450 - (450 * (1 - Math.cos((Math.PI * (y - 3600)) / 1600))) / 2;
  else z = 3000;
  if (y > 0 && y < 3600) z += 25 * Math.sin(x / 500) * Math.sin((Math.PI * y) / 3600);
  // The bunny hill beside the magic carpet: 10 m over 80 m.
  const bx = Math.abs(x - 310) < 50 ? 1 : Math.abs(x - 310) < 110 ? (110 - Math.abs(x - 310)) / 60 : 0;
  const by = y < -100 ? 0 : y < -20 ? (y + 100) / 80 : y < 20 ? 1 : y < 60 ? (60 - y) / 40 : 0;
  z += 10 * bx * by;
  return z;
}

export interface LiftDef {
  name: string;
  osm_id: string;
  kind: string;
  /** Stations: bottom, any mid-stations, top. */
  pts: XY[];
  /** Line speed, m/s. */
  speed: number;
  detachable: boolean;
  /** Rider altitude at fraction u (0 bottom, 1 top) of the line. */
  altAt?: (u: number) => number;
}

export interface PisteDef {
  name: string | null;
  osm_id: string;
  difficulty: string;
  pts: XY[];
  area?: XY[];
}

const stationZ = (p: XY) => terrain(p[0], p[1]) + 6;

export const LIFTS: Record<string, LiftDef> = {
  gondola: { name: 'Gondola One', osm_id: 'way/2001', kind: 'gondola', pts: [[0, 0], [250, 1700], [300, 3550]], speed: 6, detachable: true },
  eagle: { name: 'Eagle Express', osm_id: 'way/2002', kind: 'chair_lift', pts: [[-900, 1300], [-1000, 3300]], speed: 5, detachable: true },
  ptarmigan: { name: 'Ptarmigan Chair', osm_id: 'way/2003', kind: 'chair_lift', pts: [[900, 900], [1100, 2500]], speed: 2.3, detachable: false },
  tbar: {
    name: 'Summit T-Bar',
    osm_id: 'way/2004',
    kind: 't-bar',
    pts: [[-400, 2700], [-350, 3500]],
    speed: 3,
    detachable: false,
    // Follows the snow, with a flat bench part way up.
    altAt: (u) => {
      const zb = terrain(-400, 2700) + 1;
      const zt = terrain(-350, 3500) + 1;
      const f = u < 0.4 ? (u / 0.4) * 0.45 : u < 0.58 ? 0.45 : 0.45 + ((u - 0.58) / 0.42) * 0.55;
      return zb + (zt - zb) * f;
    },
  },
  carpet: {
    name: 'Bunny Carpet',
    osm_id: 'way/2005',
    kind: 'magic_carpet',
    pts: [[300, -100], [300, -20]],
    speed: 0.8,
    detachable: false,
    altAt: (u) => terrain(300, -100 + 80 * u) + 0.3,
  },
  bowl: { name: 'Bowl Chair', osm_id: 'way/2006', kind: 'chair_lift', pts: [[500, 5100], [450, 3650]], speed: 5, detachable: true },
};

/** Rider altitude along a cable lift: straight between stations, sagging a little in each span. */
export function liftAlt(l: LiftDef, u: number): number {
  if (l.altAt) return l.altAt(u);
  const lens = segLens(l.pts);
  const total = lens.reduce((a, b) => a + b, 0);
  let s = u * total;
  for (let i = 0; i < lens.length; i++) {
    if (s <= lens[i] || i === lens.length - 1) {
      const v = Math.min(1, Math.max(0, s / lens[i]));
      const za = stationZ(l.pts[i]);
      const zb = stationZ(l.pts[i + 1]);
      return za + v * (zb - za) - 12 * Math.sin(Math.PI * v);
    }
    s -= lens[i];
  }
  return stationZ(l.pts[l.pts.length - 1]);
}

export function segLens(pts: XY[]): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < pts.length; i++) out.push(Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]));
  return out;
}

export function pathLength(pts: XY[]): number {
  return segLens(pts).reduce((a, b) => a + b, 0);
}

/** Point at arc length s along a polyline, with the unit direction there. */
export function along(pts: XY[], s: number): { p: XY; dir: XY } {
  const lens = segLens(pts);
  let rest = Math.max(0, s);
  for (let i = 0; i < lens.length; i++) {
    if (rest <= lens[i] || i === lens.length - 1) {
      const v = lens[i] > 0 ? Math.min(1, rest / lens[i]) : 0;
      const a = pts[i];
      const b = pts[i + 1];
      const dir: XY = lens[i] > 0 ? [(b[0] - a[0]) / lens[i], (b[1] - a[1]) / lens[i]] : [1, 0];
      return { p: [a[0] + v * (b[0] - a[0]), a[1] + v * (b[1] - a[1])], dir };
    }
    rest -= lens[i];
  }
  const n = pts.length;
  return { p: pts[n - 1], dir: [1, 0] };
}

/** Sub-path between fractions of a polyline's length. */
export function subPath(pts: XY[], f0: number, f1: number): XY[] {
  const L = pathLength(pts);
  const s0 = f0 * L;
  const s1 = f1 * L;
  const out: XY[] = [along(pts, s0).p];
  let acc = 0;
  const lens = segLens(pts);
  for (let i = 0; i < lens.length; i++) {
    acc += lens[i];
    if (acc > s0 && acc < s1) out.push(pts[i + 1]);
  }
  out.push(along(pts, s1).p);
  return out;
}

export const PISTES: Record<string, PisteDef> = {
  bigDipper: { name: 'Big Dipper', osm_id: 'way/1001', difficulty: 'intermediate', pts: [[300, 3520], [520, 3000], [360, 2400], [560, 1800], [420, 1100], [200, 500], [20, 30]] },
  corduroy: { name: 'Corduroy Lane', osm_id: 'way/1002', difficulty: 'easy', pts: [[260, 1680], [60, 1200], [-150, 700], [-60, 220], [10, 40]] },
  juniper: { name: 'Juniper', osm_id: 'way/1003', difficulty: 'advanced', pts: [[-990, 3280], [-840, 2800], [-1080, 2300], [-890, 1800], [-905, 1320]] },
  ptarmigan: { name: 'Ptarmigan', osm_id: 'way/1004', difficulty: 'intermediate', pts: [[1090, 2480], [1250, 2000], [1010, 1500], [910, 920]] },
  liftLine: { name: 'Lift Line', osm_id: 'way/1005', difficulty: 'expert', pts: [[1095, 2470], [1000, 1700], [908, 925]] },
  // A cat track across the face: about 2% down over 1.6 km.
  ridgeRoad: { name: 'Ridge Road', osm_id: 'way/1006', difficulty: 'easy', pts: [[-1056, 2350], [-500, 2320], [-100, 2270], [250, 2210], [500, 2150]] },
  connector: { name: null, osm_id: 'way/1007', difficulty: 'easy', pts: [[500, 2150], [500, 1980]] },
  cornice: { name: 'Cornice', osm_id: 'way/1008', difficulty: 'advanced', pts: [[-350, 3480], [-520, 3200], [-380, 2900], [-405, 2715]] },
  bunny: { name: 'Bunny Hill', osm_id: 'way/1009', difficulty: 'novice', pts: [[312, -22], [330, -60], [310, -98]] },
  lowerMain: { name: 'Lower Main', osm_id: 'way/1011', difficulty: 'easy', pts: [[905, 905], [600, 600], [300, 250], [25, 35]] },
  sunrise: {
    name: 'Sunrise Bowl',
    osm_id: 'way/1010',
    difficulty: 'advanced',
    pts: [],
    area: [[100, 3650], [900, 3650], [900, 5150], [100, 5150], [100, 3650]],
  },
};

/** Off-piste from the Bowl Chair top down the front, through the trees to the Ptarmigan bottom: no feature here. */
export const OFFPISTE: XY[] = [[450, 3640], [650, 3300], [820, 2900], [880, 2500], [760, 2000], [700, 1700], [780, 1400], [720, 1100], [880, 930]];

/** Along the summit ridge from the gondola top to the T-bar top. */
export const RIDGE_WALK: XY[] = [[300, 3560], [0, 3540], [-340, 3505]];

/** From the T-bar bottom down to the Eagle Express bottom (unmapped glades). */
export const TO_EAGLE: XY[] = [[-405, 2715], [-600, 2200], [-800, 1700], [-905, 1320]];

/** Into Sunrise Bowl from the gondola top, down to the Bowl Chair. */
export const BOWL_LINE: XY[] = [[300, 3560], [350, 3700], [600, 4100], [400, 4500], [650, 4800], [505, 5085]];

/** Roads: valley road (flat) and a switchback road up to the upper lot. */
export const ROADS = {
  valley: [[-2600, -320], [-1800, -300], [-1000, -330], [-300, -300], [-40, -120]] as XY[],
  upperLot: [[60, -60], [600, -250], [1300, -150], [1350, 150], [900, 260], [1350, 420], [1400, 650]] as XY[],
};

export function featureCollections(): { runs: GeoJSON.FeatureCollection; lifts: GeoJSON.FeatureCollection } {
  const ll = (pts: XY[]) => pts.map(([x, y]) => {
    const [lat, lon] = toLatLon(x, y);
    return [lon, lat];
  });
  const runs: GeoJSON.Feature[] = Object.values(PISTES).map((p) => ({
    type: 'Feature',
    properties: { osm_id: p.osm_id, ...(p.name ? { name: p.name } : {}), 'piste:type': 'downhill', 'piste:difficulty': p.difficulty },
    geometry: p.area ? { type: 'Polygon', coordinates: [ll(p.area)] } : { type: 'LineString', coordinates: ll(p.pts) },
  }));
  // A cross-country trail through the base: must never be matched.
  runs.push({
    type: 'Feature',
    properties: { osm_id: 'way/1099', name: 'Valley Nordic Loop', 'piste:type': 'nordic' },
    geometry: { type: 'LineString', coordinates: ll([[-60, 200], [-40, 0], [0, -40], [200, -60]]) },
  });
  const lifts: GeoJSON.Feature[] = Object.values(LIFTS).map((l) => ({
    type: 'Feature',
    properties: { osm_id: l.osm_id, name: l.name, aerialway: l.kind },
    geometry: { type: 'LineString', coordinates: ll(l.pts) },
  }));
  // Stations come along in OSM extracts as points: must be ignored.
  lifts.push({ type: 'Feature', properties: { aerialway: 'station', name: 'Mid Station' }, geometry: { type: 'Point', coordinates: ll([[250, 1700]])[0] } });
  return { runs: { type: 'FeatureCollection', features: runs }, lifts: { type: 'FeatureCollection', features: lifts } };
}
