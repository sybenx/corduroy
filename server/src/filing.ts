// Trips build themselves (contract 0.5): every point is filed under the
// resort whose boundary plus buffer contains it, on that resort's local
// date, and each ride day joins the group's nearby trip at that resort or
// starts a new one. Nobody enters dates.
import { randomUUID } from 'node:crypto';
import type { DB } from './db.js';
import type { GeoJsonPolygon } from './contract.js';
import { TUNABLE_DEFAULTS } from './contract.js';
import { bbox, distanceToEdge, inside } from './geo.js';
import type { ResortRow, Store, TripRow } from './store.js';
import { addDays, dayRange, localDate } from './time.js';

/** Times before this are a broken clock, not a ride. */
export const EARLIEST_T = Date.UTC(2020, 0, 1);

/** A time worth filing: after 2020 and no more than a day ahead of the server. */
export function validTime(t: number, now = Date.now()): boolean {
  return Number.isFinite(t) && t >= EARLIEST_T && t <= now + 86_400_000;
}

export interface ResortGeo {
  row: ResortRow;
  boundary: GeoJsonPolygon;
  /** Bounding box grown by the buffer, for a cheap first test. */
  box: [number, number, number, number];
}

function daysApart(a: string, b: string): number {
  return Math.abs(Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000));
}

/** Local date of UTC times in one timezone, remembering the last day's range. */
export class DayCache {
  private ranges = new Map<string, [number, number, string]>();
  date(t: number, tz: string): string {
    const r = this.ranges.get(tz);
    if (r && t >= r[0] && t < r[1]) return r[2];
    const d = localDate(t, tz);
    const [s, e] = dayRange(d, tz);
    this.ranges.set(tz, [s, e, d]);
    return d;
  }
}

export class Filing {
  private cache: { sig: string; list: ResortGeo[] } | null = null;

  constructor(private db: DB, private store: Store) {}

  /** Every resort, with geometry ready for point tests. Reloads when resorts change (the CLI runs in another process). */
  resorts(): ResortGeo[] {
    const sigRow = this.db.prepare('SELECT COUNT(*) AS n, MAX(updated_at) AS u FROM resorts').get() as { n: number; u: number | null };
    const sig = `${sigRow.n}|${sigRow.u}`;
    if (this.cache?.sig === sig) return this.cache.list;
    const list = this.store.listResorts().map((row) => {
      const boundary = JSON.parse(row.boundary) as GeoJsonPolygon;
      const [w, s, e, n] = bbox(boundary);
      const padLat = row.buffer_m / 111_320;
      const padLon = padLat / Math.max(0.01, Math.cos((((s + n) / 2) * Math.PI) / 180));
      return { row, boundary, box: [w - padLon, s - padLat, e + padLon, n + padLat] as [number, number, number, number] };
    });
    this.cache = { sig, list };
    return list;
  }

  resortById(id: string | undefined | null): ResortGeo | null {
    if (!id) return null;
    return this.resorts().find((r) => r.row.id === id.toLowerCase()) ?? null;
  }

  /**
   * The resort whose boundary plus buffer contains this position. Inside one
   * boundary beats being in another's buffer; among buffers, the nearest edge.
   */
  resortAt(lon: number, lat: number): ResortGeo | null {
    let best: ResortGeo | null = null;
    let bestScore = Infinity;
    for (const r of this.resorts()) {
      const [w, s, e, n] = r.box;
      if (lon < w || lon > e || lat < s || lat > n) continue;
      const isIn = inside(lon, lat, r.boundary);
      const d = distanceToEdge(lon, lat, r.boundary);
      if (!isIn && d > r.row.buffer_m) continue;
      const score = isIn ? -d : d;
      if (score < bestScore) { bestScore = score; best = r; }
    }
    return best;
  }

  gapDays(groupId: string): number {
    const g = this.store.getGroup(groupId);
    return (g ? this.store.tunables(g).trip_gap_days : undefined) ?? (TUNABLE_DEFAULTS.trip_gap_days as number);
  }

  /**
   * Files a ride day: the group's trip at this resort whose dates, widened by
   * trip_gap_days, cover the day (the nearer one if two do), stretched to
   * include it; otherwise a new trip. Records the day on the trip.
   */
  rideDay(groupId: string, resortId: string, day: string): TripRow {
    const gap = this.gapDays(groupId);
    const trips = this.db.prepare('SELECT * FROM trips WHERE group_id = ? AND resort_id = ?').all(groupId, resortId) as TripRow[];
    let best: TripRow | null = null;
    let bestDist = Infinity;
    for (const t of trips) {
      if (day < addDays(t.start_date, -gap) || day > addDays(t.end_date, gap)) continue;
      const dist = day >= t.start_date && day <= t.end_date ? 0 : day < t.start_date ? daysApart(day, t.start_date) : daysApart(day, t.end_date);
      if (dist < bestDist || (dist === bestDist && best && t.end_date > best.end_date)) { bestDist = dist; best = t; }
    }
    if (!best) {
      best = { id: randomUUID(), group_id: groupId, resort_id: resortId, start_date: day, end_date: day, created_at: Date.now() };
      this.db.prepare('INSERT INTO trips (id, group_id, resort_id, start_date, end_date, created_at) VALUES (@id, @group_id, @resort_id, @start_date, @end_date, @created_at)').run(best);
    } else if (day < best.start_date || day > best.end_date) {
      const start = day < best.start_date ? day : best.start_date;
      const end = day > best.end_date ? day : best.end_date;
      this.db.prepare('UPDATE trips SET start_date = ?, end_date = ? WHERE id = ?').run(start, end, best.id);
      best = { ...best, start_date: start, end_date: end };
    }
    this.addDay(best.id, day);
    return best;
  }

  addDay(tripId: string, day: string): void {
    this.db.prepare('INSERT OR IGNORE INTO trip_days (trip_id, day) VALUES (?, ?)').run(tripId, day);
  }

  hasDay(tripId: string, day: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM trip_days WHERE trip_id = ? AND day = ?').get(tripId, day);
  }

  /** The group's trips that have the local date of `t` as a ride day, with that date. */
  tripsOn(groupId: string, t: number, resortId?: string): Array<{ trip: TripRow; day: string }> {
    const out: Array<{ trip: TripRow; day: string }> = [];
    for (const trip of this.store.tripsOf(groupId)) {
      if (resortId && trip.resort_id !== resortId) continue;
      const r = this.store.getResort(trip.resort_id);
      if (!r) continue;
      const day = localDate(t, r.timezone);
      if (this.hasDay(trip.id, day)) out.push({ trip, day });
    }
    return out;
  }

  riderActive(riderId: string, tripId: string, day: string): boolean {
    return !!this.db.prepare(
      'SELECT 1 FROM points WHERE trip_id = ? AND day = ? AND rider_id = ? UNION ALL SELECT 1 FROM events WHERE trip_id = ? AND day = ? AND rider_id = ? LIMIT 1',
    ).get(tripId, day, riderId, tripId, day, riderId);
  }

  /** The trip the rider is on at `t`: a ride day where they have points or events. */
  riderTripOn(riderId: string, groupId: string, t: number, resortId?: string): { trip: TripRow; day: string } | null {
    return this.tripsOn(groupId, t, resortId).find((x) => this.riderActive(riderId, x.trip.id, x.day)) ?? null;
  }

  /** The group's current trip with the latest data: someone rode there today. */
  currentTrip(groupId: string, now = Date.now()): TripRow | null {
    return this.currentTripOn(groupId, now)?.trip ?? null;
  }

  /** The group's trip with a ride day on the local date of `t` (latest data if several), with that date. */
  currentTripOn(groupId: string, t: number): { trip: TripRow; day: string } | null {
    let best: { trip: TripRow; day: string; last: number } | null = null;
    for (const { trip, day } of this.tripsOn(groupId, t)) {
      const last = (this.db.prepare('SELECT MAX(t) AS m FROM points WHERE trip_id = ? AND day = ?').get(trip.id, day) as { m: number | null }).m ?? 0;
      if (!best || last > best.last) best = { trip, day, last };
    }
    return best ? { trip: best.trip, day: best.day } : null;
  }
}
