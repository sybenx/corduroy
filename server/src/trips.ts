// Trip rules shared by the app's trip endpoints and the admin CLI: valid
// dates, no overlap within a group, resort changes only before any data.
import { randomUUID } from 'node:crypto';
import type { DB } from './db.js';
import type { Store, TripRow } from './store.js';
import { isDate } from './time.js';

/** Longest trip: end_date at most this many days after start_date. */
export const MAX_TRIP_DAYS = 60;

export class TripError extends Error {
  constructor(public status: 403 | 404 | 409 | 422, public code: 'forbidden' | 'not_found' | 'trip_overlap' | 'trip_has_data' | 'invalid', message: string, public details?: Record<string, string>) {
    super(message);
  }
}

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

export function checkDates(start: string, end: string): void {
  if (!isDate(start)) throw new TripError(422, 'invalid', 'Start date is not a real date.', { start_date: 'must be YYYY-MM-DD' });
  if (!isDate(end)) throw new TripError(422, 'invalid', 'End date is not a real date.', { end_date: 'must be YYYY-MM-DD' });
  if (end < start) throw new TripError(422, 'invalid', 'The trip ends before it starts.', { end_date: 'must not be before start_date' });
  if (daysBetween(start, end) > MAX_TRIP_DAYS) {
    throw new TripError(422, 'invalid', `A trip can be at most ${MAX_TRIP_DAYS} days after its first day.`, { end_date: `at most ${MAX_TRIP_DAYS} days after start_date` });
  }
}

/** Another trip of the group that shares a day with these dates. */
export function overlap(store: Store, groupId: string, start: string, end: string, exceptId?: string): TripRow | undefined {
  return store.tripsOf(groupId).find((t) => t.id !== exceptId && t.start_date <= end && t.end_date >= start);
}

function checkOverlap(store: Store, groupId: string, start: string, end: string, exceptId?: string): void {
  const other = overlap(store, groupId, start, end, exceptId);
  if (other) {
    const resort = store.getResort(other.resort_id)?.name ?? 'another resort';
    throw new TripError(409, 'trip_overlap', `Those dates overlap the trip to ${resort}, ${plainDates(other.start_date, other.end_date)}.`);
  }
}

/** Anything recorded under the trip: points, events, media or messages. */
export function hasData(db: DB, tripId: string): boolean {
  return !!db.prepare(
    `SELECT 1 FROM points WHERE trip_id = ? UNION ALL SELECT 1 FROM events WHERE trip_id = ?
     UNION ALL SELECT 1 FROM media WHERE trip_id = ? UNION ALL SELECT 1 FROM messages WHERE trip_id = ? LIMIT 1`,
  ).get(tripId, tripId, tripId, tripId);
}

export interface TripInput { id?: string; resort_id: string; start_date: string; end_date: string }

/** Creates a trip, or returns the one already created under this id. */
export function createTrip(db: DB, store: Store, groupId: string, input: TripInput): { trip: TripRow; created: boolean } {
  const id = (input.id ?? randomUUID()).toLowerCase();
  const existing = store.getTrip(id);
  if (existing) {
    if (existing.group_id !== groupId) throw new TripError(422, 'invalid', 'This trip id is already used.', { id: 'already used' });
    return { trip: existing, created: false };
  }
  checkDates(input.start_date, input.end_date);
  if (!store.getResort(input.resort_id.toLowerCase())) throw new TripError(404, 'not_found', 'No such resort.');
  checkOverlap(store, groupId, input.start_date, input.end_date);
  const row: TripRow = {
    id, group_id: groupId, resort_id: input.resort_id.toLowerCase(), start_date: input.start_date, end_date: input.end_date, created_at: Date.now(),
  };
  db.prepare('INSERT INTO trips (id, group_id, resort_id, start_date, end_date, created_at) VALUES (@id, @group_id, @resort_id, @start_date, @end_date, @created_at)').run(row);
  return { trip: row, created: true };
}

export function updateTrip(db: DB, store: Store, groupId: string, tripId: string, patch: { resort_id?: string; start_date?: string; end_date?: string }): TripRow {
  const trip = store.getTrip(tripId.toLowerCase());
  if (!trip) throw new TripError(404, 'not_found', 'No such trip.');
  if (trip.group_id !== groupId) throw new TripError(403, 'forbidden', 'That trip belongs to another group.');
  const start = patch.start_date ?? trip.start_date;
  const end = patch.end_date ?? trip.end_date;
  checkDates(start, end);
  let resortId = trip.resort_id;
  if (patch.resort_id !== undefined && patch.resort_id.toLowerCase() !== trip.resort_id) {
    if (!store.getResort(patch.resort_id.toLowerCase())) throw new TripError(404, 'not_found', 'No such resort.');
    if (hasData(db, trip.id)) throw new TripError(409, 'trip_has_data', 'This trip already has tracks, photos or messages, so its resort stays. Start a new trip instead.');
    resortId = patch.resort_id.toLowerCase();
  }
  checkOverlap(store, groupId, start, end, trip.id);
  db.prepare('UPDATE trips SET resort_id = ?, start_date = ?, end_date = ? WHERE id = ?').run(resortId, start, end, trip.id);
  return store.getTrip(trip.id)!;
}

export function deleteTrip(db: DB, store: Store, groupId: string, tripId: string): void {
  const trip = store.getTrip(tripId.toLowerCase());
  if (!trip) throw new TripError(404, 'not_found', 'No such trip.');
  if (trip.group_id !== groupId) throw new TripError(403, 'forbidden', 'That trip belongs to another group.');
  if (hasData(db, trip.id)) throw new TripError(409, 'trip_has_data', 'This trip already has tracks, photos or messages, so it stays.');
  db.prepare('DELETE FROM trips WHERE id = ?').run(trip.id);
}

/** A day of the trip: inside its dates, or outside them but with data filed there. */
export function isTripDay(db: DB, trip: TripRow, date: string): boolean {
  if (!isDate(date)) return false;
  if (date >= trip.start_date && date <= trip.end_date) return true;
  return !!db.prepare(
    `SELECT 1 FROM points WHERE trip_id = ? AND day = ? UNION ALL SELECT 1 FROM events WHERE trip_id = ? AND day = ?
     UNION ALL SELECT 1 FROM media WHERE trip_id = ? AND day = ? UNION ALL SELECT 1 FROM messages WHERE trip_id = ? AND day = ? LIMIT 1`,
  ).get(trip.id, date, trip.id, date, trip.id, date, trip.id, date);
}

