// GET /api/trips/{id}/days/{date}: everything the timeline needs for one day.
import type { DB } from './db.js';
import type { Day, DayStats, Event, LastSeen, Segment, Track } from './contract.js';
import { eventView, lastSeenView, type EventRow, type LastSeenRow } from './ingest.js';
import type { Store, TripRow } from './store.js';
import { localDate } from './time.js';

interface PtRow { rider_id: string; src: number; t: number; lat: number; lon: number; alt: number | null; spd: number | null }

export interface DayMedia { media: Day['media']; removed: string[]; zipUrl: string | null }

export function buildDay(db: DB, store: Store, trip: TripRow, date: string, cursor: number, since: number | null, riderFilter: string | null, now = Date.now(), media: DayMedia = { media: [], removed: [], zipUrl: null }): Day {
  const resort = store.getResort(trip.resort_id)!;
  const group = store.getGroup(trip.group_id)!;
  const riders = store.ridersOf(group.id);
  const rf = riderFilter ? ' AND rider_id = @rider' : '';
  const sf = since !== null ? ' AND seq > @since' : '';
  const params = { trip: trip.id, day: date, rider: riderFilter, since };

  // Tracks, columnar per rider. On a top-up, a rider whose track lost fixes
  // since the cursor (processing replaced them) gets the whole day, `full`.
  const fullRiders = new Set<string>(since === null ? [] : (db.prepare(
    `SELECT rider_id FROM day_stats WHERE trip_id = @trip AND day = @day${rf} AND reset_seq > @since`,
  ).all(params) as Array<{ rider_id: string }>).map((r) => r.rider_id));
  const cols = 'rider_id, src, t, lat, lon, COALESCE(alt_best, alt) AS alt, spd';
  let pts = (db.prepare(
    `SELECT ${cols} FROM points WHERE trip_id = @trip AND day = @day AND merged = 1${rf}${sf} ORDER BY rider_id, t, src`,
  ).all(params) as PtRow[]).filter((p) => !fullRiders.has(p.rider_id));
  if (fullRiders.size) {
    const whole = db.prepare(`SELECT ${cols} FROM points WHERE trip_id = @trip AND day = @day AND merged = 1 AND rider_id = @r ORDER BY t, src`);
    for (const r of fullRiders) pts = pts.concat(whole.all({ ...params, r }) as PtRow[]);
    pts.sort((a, b) => (a.rider_id < b.rider_id ? -1 : a.rider_id > b.rider_id ? 1 : a.t - b.t || a.src - b.src));
  }
  const tracks: Track[] = [];
  let cur: Track | null = null;
  for (const p of pts) {
    if (!cur || cur.rider_id !== p.rider_id) {
      cur = { rider_id: p.rider_id, t: [], lat: [], lon: [], alt: [], spd: [], src: [] };
      if (fullRiders.has(p.rider_id)) cur.full = true;
      tracks.push(cur);
    }
    cur.t.push(p.t); cur.lat.push(p.lat); cur.lon.push(p.lon); cur.alt.push(p.alt); cur.spd.push(p.spd); cur.src.push(p.src);
  }
  // A replaced track with nothing left still has to reach the map as empty.
  for (const r of fullRiders) {
    if (!tracks.some((x) => x.rider_id === r)) tracks.push({ rider_id: r, full: true, t: [], lat: [], lon: [], alt: [], spd: [], src: [] });
  }

  const events: Event[] = (db.prepare(
    `SELECT id, rider_id, t, type, airtime_ms, state, reason, low_power FROM events
     WHERE trip_id = @trip AND day = @day${rf}${sf} ORDER BY t`,
  ).all(params) as EventRow[]).map(eventView);

  // Segments and stats in full for every rider with anything new.
  let statRiders: Set<string> | null = null;
  if (since !== null) {
    statRiders = new Set<string>();
    for (const t of tracks) statRiders.add(t.rider_id);
    for (const e of events) statRiders.add(e.rider_id);
    for (const r of db.prepare(`SELECT rider_id FROM day_stats WHERE trip_id = @trip AND day = @day${rf} AND seq > @since`).all(params) as Array<{ rider_id: string }>) statRiders.add(r.rider_id);
  }
  const keep = (id: string) => !statRiders || statRiders.has(id);

  const segments: Segment[] = (db.prepare(
    `SELECT rider_id, type, start, "end", osm_id, name, difficulty, vertical_m, distance_m, top_speed_mps FROM segments
     WHERE trip_id = @trip AND day = @day${rf} ORDER BY rider_id, idx`,
  ).all(params) as Segment[]).filter((s) => keep(s.rider_id));

  const statRows = db.prepare(`SELECT * FROM day_stats WHERE trip_id = @trip AND day = @day${rf}`).all(params) as Array<{
    rider_id: string; vertical_m: number; distance_m: number; top_speed_mps: number; run_count: number; named_runs: string; biggest_air_ms: number | null; processed_until: number;
  }>;
  const stats: DayStats[] = statRows.filter((s) => keep(s.rider_id)).map((s) => ({
    rider_id: s.rider_id,
    vertical_m: s.vertical_m,
    distance_m: s.distance_m,
    top_speed_mps: s.top_speed_mps,
    run_count: s.run_count,
    named_runs: JSON.parse(s.named_runs) as string[],
    biggest_air_ms: s.biggest_air_ms,
  }));

  // Segments and stats cover data up to the least-processed rider of the day.
  const withPoints = db.prepare(`SELECT DISTINCT rider_id FROM points WHERE trip_id = @trip AND day = @day${rf}`).all(params) as Array<{ rider_id: string }>;
  const until = new Map(statRows.map((s) => [s.rider_id, s.processed_until]));
  let processedUntil = withPoints.length ? Infinity : 0;
  for (const r of withPoints) processedUntil = Math.min(processedUntil, until.get(r.rider_id) ?? 0);

  const messages = (db.prepare(
    `SELECT id, rider_id, t, text, trip_id FROM messages WHERE trip_id = @trip AND day = @day${rf}${sf} ORDER BY t`,
  ).all(params) as Day['messages']);

  const day: Day = {
    trip: store.tripView(trip, now),
    date,
    cursor: String(cursor),
    riders: riders.map((r) => store.riderView(r)),
    tracks,
    segments,
    events,
    media: media.media,
    messages,
    stats,
    processed_until: processedUntil === Infinity ? 0 : processedUntil,
    media_zip_url: media.zipUrl,
  };
  if (since !== null) day.removed_media = media.removed;

  if (date === localDate(now, resort.timezone)) {
    const staleS = store.tunables(group).stale_after_s;
    const isToday = (t: number) => localDate(t, resort.timezone) === date;
    const rows = db.prepare(
      `SELECT l.* FROM last_seen l JOIN riders r ON r.id = l.rider_id WHERE r.group_id = ?`,
    ).all(group.id) as LastSeenRow[];
    const ls: LastSeen[] = [];
    for (const row of rows) {
      if (riderFilter && row.rider_id !== riderFilter) continue;
      if (!isToday(row.t)) continue;
      ls.push(lastSeenView(row, staleS, now, isToday));
    }
    day.last_seen = ls;
  }
  return day;
}

/** Today's last pings for the stream snapshot. */
export function todaysLastSeen(db: DB, store: Store, groupId: string, tz: string, now = Date.now()): LastSeen[] {
  const group = store.getGroup(groupId)!;
  const staleS = store.tunables(group).stale_after_s;
  const today = localDate(now, tz);
  const isToday = (t: number) => localDate(t, tz) === today;
  const rows = db.prepare(`SELECT l.* FROM last_seen l JOIN riders r ON r.id = l.rider_id WHERE r.group_id = ?`).all(groupId) as LastSeenRow[];
  return rows.filter((r) => isToday(r.t)).map((r) => lastSeenView(r, staleS, now, isToday));
}
