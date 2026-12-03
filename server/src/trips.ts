// Trips build themselves from data (filing.ts). This is only the admin CLI's
// repair path: create a trip by hand with valid, non-overlapping dates. Data
// that lands on or near those dates at that resort then joins it.
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DB } from './db.js';
import type { Store, TripRow } from './store.js';
import { isDate } from './time.js';

/** Longest trip: end_date at most this many days after start_date. */
export const MAX_TRIP_DAYS = 60;

export class TripError extends Error {}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Dec 7 to 12, 2026", "Dec 30, 2026 to Jan 2, 2027", "Dec 7, 2026". */
export function plainDates(start: string, end: string): string {
  const [y1, m1, d1] = start.split('-').map(Number);
  const [y2, m2, d2] = end.split('-').map(Number);
  if (start === end) return `${MONTHS[m1 - 1]} ${d1}, ${y1}`;
  if (y1 !== y2) return `${MONTHS[m1 - 1]} ${d1}, ${y1} to ${MONTHS[m2 - 1]} ${d2}, ${y2}`;
  if (m1 !== m2) return `${MONTHS[m1 - 1]} ${d1} to ${MONTHS[m2 - 1]} ${d2}, ${y1}`;
  return `${MONTHS[m1 - 1]} ${d1} to ${d2}, ${y1}`;
}

/**
 * Removes a trip and what is filed under it: points, events, segments,
 * stats, photos and videos (files too). Messages are kept, without a trip.
 */
export function removeTrip(db: DB, mediaDir: string, tripId: string): Record<string, number> {
  const out: Record<string, number> = {};
  db.transaction(() => {
    const media = db.prepare('SELECT id FROM media WHERE trip_id = ?').all(tripId) as Array<{ id: string }>;
    for (const table of ['points', 'events', 'segments', 'day_stats', 'media', 'trip_days']) {
      out[table] = db.prepare(`DELETE FROM ${table} WHERE trip_id = ?`).run(tripId).changes;
    }
    out.messages_unfiled = db.prepare('UPDATE messages SET trip_id = NULL, day = NULL WHERE trip_id = ?').run(tripId).changes;
    out.trips = db.prepare('DELETE FROM trips WHERE id = ?').run(tripId).changes;
    for (const m of media) rmSync(join(mediaDir, m.id), { recursive: true, force: true });
  })();
  return out;
}

export function createTrip(db: DB, store: Store, groupId: string, input: { resort_id: string; start_date: string; end_date: string }): TripRow {
  const { start_date: start, end_date: end } = input;
  if (!isDate(start) || !isDate(end)) throw new TripError('Dates are YYYY-MM-DD.');
  if (end < start) throw new TripError('The trip ends before it starts.');
  if (daysBetween(start, end) > MAX_TRIP_DAYS) throw new TripError(`A trip can be at most ${MAX_TRIP_DAYS} days after its first day.`);
  if (!store.getResort(input.resort_id)) throw new TripError('No such resort.');
  // Trips at different resorts may share dates (a day at each); only the same resort conflicts.
  const other = store.tripsOf(groupId).find((t) => t.resort_id === input.resort_id && t.start_date <= end && t.end_date >= start);
  if (other) {
    const resort = store.getResort(other.resort_id)?.name ?? 'another resort';
    throw new TripError(`Those dates overlap the trip to ${resort}, ${plainDates(other.start_date, other.end_date)}.`);
  }
  const row: TripRow = { id: randomUUID(), group_id: groupId, resort_id: input.resort_id, start_date: start, end_date: end, created_at: Date.now() };
  db.prepare('INSERT INTO trips (id, group_id, resort_id, start_date, end_date, created_at) VALUES (@id, @group_id, @resort_id, @start_date, @end_date, @created_at)').run(row);
  return row;
}
