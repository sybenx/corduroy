// Run and lift status shared by riders (contract 0.7.0): names from the
// resort's own status page are matched to the map's runs and lifts.
import type { DB } from './db.js';
import type { S } from './contract.js';
import type { ResortFeatures } from './processing/index.js';

export type ResortStatusIn = S['ResortStatusIn'];
export type ResortStatus = S['ResortStatus'];

/**
 * Words that only say what kind of lift or run it is ("Express", "Platter",
 * "Bowl", "Run"). Dropped only in the last, loosest pass.
 */
const KIND_WORDS = new Set(['express', 'lift', 'chair', 'chairlift', 'quad', 'six', 'platter', 'tbar', 't', 'bar', 'carpet', 'surface', 'the', 'run', 'bowl']);
/** Segment words some maps put in front ("Lower Lion's Way") and status pages after ("Lionsway - Lower"). */
const SEGMENT_PREFIX = /^(upper|lower|middle|east|west|north|south)\s+/i;

function words(name: string): string[] {
  return name
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // accents: "Cafe" = "Caf\u00e9"
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/#\s*\d+\b/g, ' ') // "#38"
    .replace(/\bno\.?\s*\d+\b/g, ' ') // "No. 4"
    .replace(/['\u2019`]/g, '') // apostrophes join: "Earl's" = "Earls"
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** The name without its segment: " - Upper" or " - Race Trail" after, "Lower " before. */
function base(name: string): string {
  const i = name.lastIndexOf(' - ');
  return (i > 0 ? name.slice(0, i) : name).replace(SEGMENT_PREFIX, '');
}

// Keys drop spaces too, so "Cut Off" = "Cutoff" and "Lion's Way" = "Lionsway".
const key = (ws: string[]) => ws.join('');
export const fullKey = (name: string) => key(words(name));
export const baseKey = (name: string) => key(words(base(name)));
export const looseKey = (name: string) => key(words(base(name)).filter((w) => !KIND_WORDS.has(w)));

interface Named { osm_id: string; name: string }

/** Matches status names to map features, from the strictest rule to the loosest. */
/** The segment part of a name ("Lower" in "X - Lower" or "Lower X"), or "". */
function segment(name: string): string {
  const i = name.lastIndexOf(' - ');
  if (i > 0) return key(words(name.slice(i + 3)));
  const m = SEGMENT_PREFIX.exec(name);
  return m ? key(words(m[1])) : '';
}

/**
 * Matches status names to map features, strictest rule first. A segment
 * ("X - Upper") maps to that segment, else to the whole run "X"; a whole
 * name maps to all of its segments. A segment never maps to a sibling
 * ("X - Lower"): that is different terrain.
 */
export class NameMatcher {
  private exact = new Map<string, string[]>();
  private bySegment = new Map<string, string[]>();
  private whole = new Map<string, string[]>();
  private allSegments = new Map<string, string[]>();
  private looseSegment = new Map<string, string[]>();
  private looseWhole = new Map<string, string[]>();
  private looseAll = new Map<string, string[]>();

  constructor(features: Named[]) {
    const add = (m: Map<string, string[]>, k: string, id: string) => {
      if (!k || k.startsWith('|')) return;
      const list = m.get(k) ?? [];
      if (!list.includes(id)) list.push(id);
      m.set(k, list);
    };
    for (const f of features) {
      const seg = segment(f.name);
      add(this.exact, fullKey(f.name), f.osm_id);
      if (seg) {
        add(this.bySegment, `${baseKey(f.name)}|${seg}`, f.osm_id);
        add(this.allSegments, baseKey(f.name), f.osm_id);
        add(this.looseSegment, `${looseKey(f.name)}|${seg}`, f.osm_id);
        add(this.looseAll, looseKey(f.name), f.osm_id);
      } else {
        add(this.whole, fullKey(f.name), f.osm_id);
        add(this.looseWhole, looseKey(f.name), f.osm_id);
      }
    }
  }

  match(name: string): string[] {
    const seg = segment(name);
    const found = seg
      ? this.exact.get(fullKey(name)) ?? // "Avanti - Lower" = "Avanti - Lower"
        this.bySegment.get(`${baseKey(name)}|${seg}`) ?? // "Lionsway - Lower" = "Lower Lion's Way"
        this.whole.get(baseKey(name)) ?? // "Avanti - Upper" -> the whole "Avanti"
        this.looseSegment.get(`${looseKey(name)}|${seg}`) ??
        this.looseWhole.get(looseKey(name)) // "Ruder's - Lower" -> "Ruder's Run"
      : this.exact.get(fullKey(name)) ?? // "Lover's Leap" = "Lovers Leap"
        this.allSegments.get(fullKey(name)) ?? // "Avanti" -> every "Avanti - X"
        this.looseWhole.get(looseKey(name)) ?? // "Earl's Express #38" -> "Earl's Express Lift"
        this.looseAll.get(looseKey(name));
    return (found ?? []).slice();
  }
}

function named(fc: GeoJSON.FeatureCollection | undefined): Named[] {
  const out: Named[] = [];
  for (const f of fc?.features ?? []) {
    const p = (f.properties ?? {}) as { osm_id?: unknown; name?: unknown };
    if (typeof p.osm_id === 'string' && typeof p.name === 'string' && p.name.trim()) out.push({ osm_id: p.osm_id, name: p.name });
  }
  return out;
}

/** Status entries with the map features they name. */
export function matchStatus(input: ResortStatusIn, features: ResortFeatures | null): Pick<ResortStatus, 'lifts' | 'runs'> {
  const lifts = new NameMatcher(named(features?.lifts));
  const runs = new NameMatcher(named(features?.runs));
  return {
    lifts: input.lifts.map((l) => ({ ...l, osm_ids: lifts.match(l.name) })),
    runs: input.runs.map((r) => ({ ...r, osm_ids: runs.match(r.name) })),
  };
}

export class StatusStore {
  constructor(private db: DB) {}

  get(resortId: string): ResortStatus | null {
    const row = this.db.prepare('SELECT body FROM resort_status WHERE resort_id = ?').get(resortId) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as ResortStatus) : null;
  }

  /** Keeps the newest by source_time. Returns the status now kept and whether it changed. */
  put(resortId: string, input: ResortStatusIn, sharedBy: string | null, features: ResortFeatures | null, now = Date.now()): { status: ResortStatus; stored: boolean } {
    const current = this.get(resortId);
    if (current && current.source_time >= input.source_time) return { status: current, stored: false };
    const status: ResortStatus = { resort_id: resortId, source_time: input.source_time, received_at: now, shared_by: sharedBy, ...matchStatus(input, features) };
    this.db.prepare(
      `INSERT INTO resort_status (resort_id, source_time, received_at, body) VALUES (?, ?, ?, ?)
       ON CONFLICT(resort_id) DO UPDATE SET source_time = excluded.source_time, received_at = excluded.received_at, body = excluded.body`,
    ).run(resortId, input.source_time, now, JSON.stringify(status));
    return { status, stored: true };
  }
}
