// Storing what trackers send: points, events and live pings. Points are
// filed under the resort that contains them, on its local date, which builds
// the group's trips (see filing.ts); points in no resort are dropped.
import type { DB, Seq } from './db.js';
import type { BatchResult, Event, EventIn, LastSeen, Point, StopReason, TrackerState, Tunables } from './contract.js';
import { TUNABLE_DEFAULTS } from './contract.js';
import { validator } from './contract.js';
import { haversine } from './geo.js';
import { DayCache, validTime, type Filing } from './filing.js';
import type { Hub } from './hub.js';
import type { Processor } from './processor.js';
import type { GroupRow, RiderRow, Store } from './store.js';
import { localDate } from './time.js';

export const SRC = { phone: 0, garmin: 1, owntracks: 2 } as const;
export type SrcCode = 0 | 1 | 2;
export const SRC_NAME = ['phone', 'garmin', 'owntracks'] as const;

/** An event with no resort and no ride day yet waits this long for the rider's first point. */
const PENDING_EVENT_MS = 10 * 60_000;
/** Events newer than this go out on the stream one by one; older ones as a day update. */
const LIVE_EVENT_WINDOW_MS = 10 * 60_000;
/** OwnTracks counts as moving above this speed or this far from where it stopped. */
const OT_MOVING_MPS = 1.0;
const OT_MOVING_M = 30;

export interface LastSeenRow {
  rider_id: string;
  t: number;
  state: TrackerState;
  reason: StopReason | null;
  low_power: number | null;
  batt: number | null;
  fix: string | null;
  src: number;
  anchor_lat: number | null;
  anchor_lon: number | null;
  moved_at: number | null;
  stale: number;
  /** When the rider entered `state`; kept across pings in the same state. */
  state_since: number | null;
  /** Why the phone cannot record right now (TrackerFault); cleared by the next ping without one. */
  fault: string | null;
}

export interface Touched { tripId: string; day: string; riderId: string; groupId: string }

export class Ingest {
  /** Events waiting for the rider's first point of the day, by rider. */
  private pending = new Map<string, Array<{ e: EventIn; until: number }>>();
  private insertPoint;
  private insertEvent;
  private upsertLastSeen;

  constructor(
    private db: DB,
    private store: Store,
    private seq: Seq,
    private hub: Hub,
    private processor: Processor,
    private filing: Filing,
  ) {
    this.insertPoint = db.prepare(
      `INSERT OR IGNORE INTO points (rider_id, src, t, trip_id, day, lat, lon, alt, p, spd, acc, seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.insertEvent = db.prepare(
      `INSERT OR IGNORE INTO events (id, rider_id, trip_id, day, t, type, airtime_ms, state, reason, low_power, seq, created_at, fault)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.upsertLastSeen = db.prepare(
      `INSERT INTO last_seen (rider_id, t, state, reason, low_power, batt, fix, src, anchor_lat, anchor_lon, moved_at, stale, state_since, fault)
       VALUES (@rider_id, @t, @state, @reason, @low_power, @batt, @fix, @src, @anchor_lat, @anchor_lon, @moved_at, 0, @state_since, @fault)
       ON CONFLICT(rider_id) DO UPDATE SET t = excluded.t, state = excluded.state, reason = excluded.reason,
         low_power = excluded.low_power, batt = excluded.batt, fix = excluded.fix, src = excluded.src,
         anchor_lat = excluded.anchor_lat, anchor_lon = excluded.anchor_lon, moved_at = excluded.moved_at, stale = 0,
         state_since = excluded.state_since, fault = excluded.fault`,
    );
  }

  /**
   * Stores valid points. `points` must already be valid `Point`s. With
   * `boundaryCheck`, points outside the trip resort's boundary plus buffer are
   * dropped. Every source is checked, so lodging never reaches the map even
   * if a phone sends it.
   */
  storePoints(rider: RiderRow, src: SrcCode, points: Point[]): {
    accepted: number; duplicates: number; dropped: number; rejected: number; touched: Map<string, Touched>;
  } {
    let accepted = 0, duplicates = 0, dropped = 0, rejected = 0;
    const touched = new Map<string, Touched>();
    const maxAcc = this.recordMaxAccuracy(rider);
    const days = new DayCache();
    const trips = new Map<string, string>();
    const now = Date.now();
    const seq = this.seq.next();
    this.db.transaction(() => {
      for (const p of points) {
        // Defence in depth: trackers never send fixes this rough.
        if (p.acc !== undefined && p.acc > maxAcc) { rejected++; continue; }
        // A broken clock would start a trip in 1970 or 3270.
        if (!validTime(p.t, now)) { rejected++; continue; }
        const resort = this.filing.resortAt(p.lon, p.lat);
        if (!resort) { dropped++; continue; }
        const day = days.date(p.t, resort.row.timezone);
        const key = `${resort.row.id}|${day}`;
        let tripId = trips.get(key);
        if (!tripId) {
          const merges = this.filing.merges;
          tripId = this.filing.rideDay(rider.group_id, resort.row.id, day, rider.id).id;
          if (this.filing.merges !== merges) trips.clear(); // a cached trip may be gone
          trips.set(key, tripId);
        }
        const r = this.insertPoint.run(rider.id, src, p.t, tripId, day, p.lat, p.lon, p.alt ?? null, p.p ?? null, p.spd ?? null, p.acc ?? null, seq);
        if (r.changes) {
          accepted++;
          const tk = `${tripId}|${day}`;
          if (!touched.has(tk)) touched.set(tk, { tripId, day, riderId: rider.id, groupId: rider.group_id });
        } else duplicates++;
      }
    })();
    // A merge during this call may have moved some of these days to another trip.
    for (const [k, t] of touched) {
      if (!this.store.getTrip(t.tripId)) touched.delete(k);
      else this.processor.schedule(t);
    }
    if (accepted && this.pending.has(rider.id)) this.filePending(rider);
    return { accepted, duplicates, dropped, rejected, touched };
  }

  recordMaxAccuracy(rider: RiderRow): number {
    const g = this.store.getGroup(rider.group_id);
    return (g ? this.store.tunables(g).record_max_accuracy_m : undefined) ?? (TUNABLE_DEFAULTS.record_max_accuracy_m as number);
  }

  /** NDJSON lines of a points batch. Bad lines are counted, never fatal. */
  storeBatch(rider: RiderRow, batchId: string, text: string): BatchResult {
    const prior = this.db.prepare('SELECT lines FROM batches WHERE id = ?').get(batchId) as { lines: number } | undefined;
    if (prior) return { accepted: 0, duplicates: prior.lines, dropped: 0, rejected: 0 };
    const isPoint = validator('Point');
    const valid: Point[] = [];
    let rejected = 0, lines = 0;
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      lines++;
      let obj: unknown;
      try { obj = JSON.parse(line); } catch { rejected++; continue; }
      if (!isPoint(obj)) { rejected++; continue; }
      valid.push(obj as Point);
    }
    const r = this.storePoints(rider, SRC.phone, valid);
    const result: BatchResult = { accepted: r.accepted, duplicates: r.duplicates, dropped: r.dropped, rejected: rejected + r.rejected };
    this.db.prepare('INSERT OR IGNORE INTO batches (id, rider_id, lines, result, created_at) VALUES (?, ?, ?, ?, ?)').run(batchId, rider.id, lines, JSON.stringify(result), Date.now());
    for (const t of r.touched.values()) this.hub.broadcast(t.groupId, { type: 'day_updated', trip_id: t.tripId, date: t.day, rider_id: t.riderId });
    return result;
  }

  /** Files waiting events once the rider's points have made a ride day. */
  private filePending(rider: RiderRow): void {
    const now = Date.now();
    const list = (this.pending.get(rider.id) ?? []).filter((p) => p.until >= now);
    this.pending.delete(rider.id);
    if (list.length) this.storeEvents(rider, list.map((p) => p.e), new Map(list.map((p) => [p.e.id.toLowerCase(), p.until])));
  }

  /**
   * Stores events. One without a resort, sent before the rider's first point
   * of the day, waits up to PENDING_EVENT_MS for that point (counted as
   * accepted) instead of being dropped. `waiting` carries the deadlines of
   * events being filed again.
   */
  storeEvents(rider: RiderRow, events: unknown[], waiting?: Map<string, number>): BatchResult {
    const isEvent = validator('EventIn');
    let accepted = 0, duplicates = 0, dropped = 0, rejected = 0;
    const now = Date.now();
    const fresh: Event[] = [];
    const touched = new Map<string, Touched>();
    const seq = this.seq.next();
    this.db.transaction(() => {
      for (const raw of events) {
        if (!isEvent(raw)) { rejected++; continue; }
        const e = raw as EventIn;
        if (e.type === 'jump' && e.airtime_ms === undefined) { rejected++; continue; }
        if (e.type === 'state' && e.state === undefined) { rejected++; continue; }
        if (!validTime(e.t, now)) { rejected++; continue; }
        const id = e.id.toLowerCase();
        const exists = this.db.prepare('SELECT 1 FROM events WHERE id = ?').get(id);
        const queued = !waiting && (this.pending.get(rider.id) ?? []).some((p) => p.e.id.toLowerCase() === id);
        if (exists || queued) { duplicates++; continue; }
        // With the session resort: that resort's ride day (made if needed).
        // Without: the trip the rider has points or events in that day.
        const resort = this.filing.resortById(e.resort_id);
        let at: { tripId: string; day: string } | null = null;
        if (resort) {
          const day = localDate(e.t, resort.row.timezone);
          at = { tripId: this.filing.rideDay(rider.group_id, resort.row.id, day, rider.id).id, day };
        } else {
          const on = this.filing.riderTripOn(rider.id, rider.group_id, e.t);
          if (on) at = { tripId: on.trip.id, day: on.day };
        }
        if (!at) {
          const until = waiting?.get(id) ?? now + PENDING_EVENT_MS;
          if (!resort && until > now) {
            const list = this.pending.get(rider.id) ?? [];
            list.push({ e, until });
            this.pending.set(rider.id, list);
            accepted++;
          } else dropped++;
          continue;
        }
        const reason = e.type === 'state' && e.state === 'stopped' ? e.reason ?? null : null;
        const lowPower = e.type === 'state' && e.low_power !== undefined ? (e.low_power ? 1 : 0) : null;
        const fault = e.type === 'state' ? e.fault ?? null : null;
        this.insertEvent.run(id, rider.id, at.tripId, at.day, e.t, e.type, e.type === 'jump' ? e.airtime_ms : null, e.type === 'state' ? e.state : null, reason, lowPower, seq, now, fault);
        accepted++;
        const ev = eventView({ id, rider_id: rider.id, t: e.t, type: e.type, airtime_ms: e.type === 'jump' ? e.airtime_ms! : null, state: e.type === 'state' ? e.state! : null, reason, low_power: lowPower, fault });
        const key = `${at.tripId}|${at.day}`;
        if (!touched.has(key)) touched.set(key, { tripId: at.tripId, day: at.day, riderId: rider.id, groupId: rider.group_id });
        if (now - e.t <= LIVE_EVENT_WINDOW_MS) fresh.push(ev);
      }
    })();
    for (const ev of fresh.sort((a, b) => a.t - b.t)) this.hub.broadcast(rider.group_id, { type: 'event', event: ev });
    for (const t of touched.values()) {
      this.processor.schedule(t);
      if (fresh.length < accepted) this.hub.broadcast(t.groupId, { type: 'day_updated', trip_id: t.tripId, date: t.day, rider_id: t.riderId });
    }
    // A day filed by these events may let waiting ones in.
    if (!waiting && touched.size && this.pending.has(rider.id)) this.filePending(rider);
    return { accepted, duplicates, dropped, rejected };
  }

  /** A live ping: store its fix as a phone point and update last seen. */
  live(rider: RiderRow, group: GroupRow, ping: { t?: number; batt: number | null; state: TrackerState; reason?: StopReason; low_power?: boolean; fault?: string; resort_id?: string; fix?: Point }, src: SrcCode): LastSeen {
    const now = Date.now();
    const prev = this.getLastSeen(rider.id);
    let fixJson = prev?.fix ?? null;
    if (ping.fix) {
      // Nothing from outside every resort is recorded, not even as the dot.
      this.storePoints(rider, src, [ping.fix]);
      const rough = ping.fix.acc !== undefined && ping.fix.acc > this.recordMaxAccuracy(rider);
      if (!rough && validTime(ping.fix.t, now) && this.filing.resortAt(ping.fix.lon, ping.fix.lat)) fixJson = JSON.stringify(ping.fix);
    }
    // Riding at the session resort files the ride day even before a point lands.
    const resort = this.filing.resortById(ping.resort_id);
    if (ping.state === 'riding' && resort) {
      const at = ping.t !== undefined && validTime(ping.t, now) ? Math.min(ping.t, now) : now;
      this.filing.rideDay(rider.group_id, resort.row.id, localDate(at, resort.row.timezone), rider.id);
    }
    const row: LastSeenRow = {
      rider_id: rider.id,
      t: now,
      state: ping.state,
      reason: ping.state === 'stopped' ? ping.reason ?? null : null,
      low_power: ping.low_power === undefined ? null : ping.low_power ? 1 : 0,
      batt: ping.batt,
      fix: fixJson,
      src,
      anchor_lat: prev?.anchor_lat ?? null,
      anchor_lon: prev?.anchor_lon ?? null,
      moved_at: prev?.moved_at ?? null,
      stale: 0,
      // Same state as before: keep when it began. A change: when the phone sent it.
      state_since: prev && prev.state === ping.state && prev.state_since !== null ? prev.state_since : Math.min(ping.t ?? now, now),
      fault: ping.fault ?? null,
    };
    this.upsertLastSeen.run(row);
    const view = lastSeenView(row, this.store.tunables(group), now);
    this.hub.broadcast(group.id, { type: 'ping', ping: view });
    return view;
  }

  /** One OwnTracks message. Never throws for bad input. */
  owntracks(rider: RiderRow, group: GroupRow, msg: unknown): void {
    if (!msg || typeof msg !== 'object') return;
    const m = msg as Record<string, unknown>;
    if (m._type !== 'location') return;
    const { lat, lon, tst } = m;
    if (typeof lat !== 'number' || typeof lon !== 'number' || typeof tst !== 'number') return;
    const p: Point = { t: Math.round(tst * 1000), lat, lon };
    if (typeof m.alt === 'number') p.alt = m.alt;
    if (typeof m.acc === 'number' && m.acc >= 0) p.acc = m.acc;
    p.spd = typeof m.vel === 'number' && m.vel >= 0 ? m.vel / 3.6 : 0;
    if (!validator('Point')(p)) return;
    const batt = typeof m.batt === 'number' && Number.isInteger(m.batt) && m.batt >= 0 && m.batt <= 100 ? m.batt : null;

    if (p.acc !== undefined && p.acc > this.recordMaxAccuracy(rider)) return; // too rough to use
    if (!validTime(p.t)) return; // a broken clock
    const prev = this.getLastSeen(rider.id);
    if (prev && prev.src === SRC.owntracks && prev.fix && JSON.parse(prev.fix).t > p.t) {
      // An older queued fix: keep it for the track, do not move the dot back.
      this.storePoints(rider, SRC.owntracks, [p]);
      return;
    }
    const tun = this.store.tunables(group);
    const now = Date.now();
    if (!this.filing.resortAt(p.lon, p.lat)) {
      if (!prev) return; // never seen at a resort: nothing to show
      // Left the resort: show as stopped, keep the last inside position.
      const row: LastSeenRow = {
        rider_id: rider.id, t: now, state: 'stopped', reason: 'boundary', low_power: null, batt,
        fix: prev?.fix ?? null, src: SRC.owntracks, anchor_lat: null, anchor_lon: null, moved_at: null, stale: 0,
        state_since: prev?.state === 'stopped' && prev.state_since !== null ? prev.state_since : Math.min(p.t, now),
        fault: null,
      };
      this.upsertLastSeen.run(row);
      this.hub.broadcast(group.id, { type: 'ping', ping: lastSeenView(row, tun, now) });
      return;
    }
    this.storePoints(rider, SRC.owntracks, [p]);
    let anchorLat = prev?.anchor_lat ?? null, anchorLon = prev?.anchor_lon ?? null, movedAt = prev?.moved_at ?? null;
    const moving = anchorLat === null || anchorLon === null || movedAt === null || (p.spd ?? 0) >= OT_MOVING_MPS ||
      haversine(anchorLat, anchorLon, p.lat, p.lon) > Math.max(OT_MOVING_M, p.acc ?? 0);
    if (moving) { anchorLat = p.lat; anchorLon = p.lon; movedAt = p.t; }
    const state: TrackerState = p.t - movedAt! >= tun.pause_after_still_s * 1000 ? 'paused' : 'riding';
    // Derived state: paused began once the rider had been still long enough;
    // riding began when movement was first seen after something else.
    const since = state === 'paused'
      ? movedAt! + tun.pause_after_still_s * 1000
      : prev?.state === 'riding' && prev.state_since !== null ? prev.state_since : movedAt!;
    const row: LastSeenRow = {
      rider_id: rider.id, t: now, state, reason: null, low_power: null, batt, fix: JSON.stringify(p),
      src: SRC.owntracks, anchor_lat: anchorLat, anchor_lon: anchorLon, moved_at: movedAt, stale: 0, state_since: since, fault: null,
    };
    this.upsertLastSeen.run(row);
    this.hub.broadcast(group.id, { type: 'ping', ping: lastSeenView(row, tun, now) });
  }

  getLastSeen(riderId: string): LastSeenRow | undefined {
    return this.db.prepare('SELECT * FROM last_seen WHERE rider_id = ?').get(riderId) as LastSeenRow | undefined;
  }

  /**
   * Marks riders stale after `stale_after_s` without a ping
   * (`paused_stale_after_s` when the last ping said paused) and tells the stream.
   */
  checkStale(now = Date.now()): void {
    const rows = this.db.prepare(
      `SELECT l.*, r.group_id AS group_id FROM last_seen l JOIN riders r ON r.id = l.rider_id WHERE l.stale = 0`,
    ).all() as Array<LastSeenRow & { group_id: string }>;
    const tunCache = new Map<string, StaleTunables>();
    for (const row of rows) {
      let tun = tunCache.get(row.group_id);
      if (tun === undefined) {
        const g = this.store.getGroup(row.group_id);
        tun = g ? this.store.tunables(g) : TUNABLE_DEFAULTS;
        tunCache.set(row.group_id, tun);
      }
      if (isStale(row, tun, now)) {
        this.db.prepare('UPDATE last_seen SET stale = 1 WHERE rider_id = ? AND t = ?').run(row.rider_id, row.t);
        this.hub.broadcast(row.group_id, { type: 'ping', ping: lastSeenView({ ...row, stale: 1 }, tun, now) });
      }
    }
  }
}

export type StaleTunables = Pick<Tunables, 'stale_after_s' | 'paused_stale_after_s'>;

/** No ping for `stale_after_s`, or `paused_stale_after_s` when the last ping said paused. */
export function isStale(row: { t: number; state: string }, tun: StaleTunables, now = Date.now()): boolean {
  const limitS = row.state === 'paused' ? tun.paused_stale_after_s ?? (TUNABLE_DEFAULTS.paused_stale_after_s as number) : tun.stale_after_s;
  return now - row.t > limitS * 1000;
}

export function lastSeenView(row: LastSeenRow, tun: StaleTunables, now = Date.now(), fixDay?: (t: number) => boolean): LastSeen {
  const out: LastSeen = {
    rider_id: row.rider_id,
    t: row.t,
    state: row.state,
    batt: row.batt,
    stale: isStale(row, tun, now),
  };
  if (row.fault) out.fault = row.fault as LastSeen['fault'];
  if (row.state_since !== null && row.state_since !== undefined) out.state_since = row.state_since;
  if (row.reason) out.reason = row.reason;
  if (row.low_power !== null) out.low_power = !!row.low_power;
  if (row.fix) {
    const fix = JSON.parse(row.fix) as Point;
    if (!fixDay || fixDay(fix.t)) out.fix = fix;
  }
  return out;
}

export interface EventRow {
  id: string; rider_id: string; t: number; type: 'jump' | 'state';
  airtime_ms: number | null; state: TrackerState | null; reason: StopReason | null; low_power: number | null;
  fault?: string | null;
}

export function eventView(r: EventRow): Event {
  const e: Event = { id: r.id, rider_id: r.rider_id, t: r.t, type: r.type };
  if (r.airtime_ms !== null) e.airtime_ms = r.airtime_ms;
  if (r.state !== null) e.state = r.state;
  if (r.reason !== null) e.reason = r.reason;
  if (r.low_power !== null) e.low_power = !!r.low_power;
  if (r.fault) e.fault = r.fault as Event['fault'];
  return e;
}

