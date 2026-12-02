// Wires the server to the store: picks the trip, loads the resort and today,
// follows the live stream, and tops the day up when late data lands.
import { api, HttpError, type Day, type StreamEvent, type Trip } from './api';
import { onTokenChange } from './auth';
import { LiveStream } from './stream';
import { changed, mergeTrack, serverNow, state, update } from './store';
import { showResort } from './map/map';

export function localDate(ms: number, tz: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

function pickTrip(trips: Trip[]): Trip | null {
  return (
    trips.find((t) => t.status === 'current') ??
    [...trips].filter((t) => t.status === 'upcoming').sort((a, b) => a.start_date.localeCompare(b.start_date))[0] ??
    trips[0] ??
    null
  );
}

let resortShown: string | null = null;
async function useTrip(trip: Trip) {
  const same = state.trip?.id === trip.id;
  update({ trip, phase: 'ready' });
  if (resortShown !== trip.resort.id) {
    resortShown = trip.resort.id;
    try {
      const pkg = await api.pkg(trip.resort.id);
      update({ pkg });
      await showResort(pkg);
    } catch (e) {
      console.warn('resort package', e);
      resortShown = null;
    }
  }
  if (!same || !state.date) void loadDay();
}

function applyDay(d: Day, full: boolean) {
  for (const r of d.riders) state.riders.set(r.id, r);
  if (full) state.tracks.clear();
  for (const tr of d.tracks) mergeTrack(tr.rider_id, tr);
  for (const s of d.stats) state.stats.set(s.rider_id, s);
  if (d.last_seen) {
    for (const ls of d.last_seen) {
      const cur = state.lastSeen.get(ls.rider_id);
      if (!cur || ls.t >= cur.t) state.lastSeen.set(ls.rider_id, ls);
    }
  }
  state.cursor = d.cursor;
  state.tracksRev++;
  changed();
}

let dayLoading: Promise<void> | null = null;
async function loadDay() {
  const trip = state.trip;
  if (!trip) return;
  const date = localDate(serverNow(), trip.resort.timezone);
  if (date < trip.start_date || date > trip.end_date) {
    // Not a trip day: nothing recorded for today.
    update({ date, cursor: null });
    state.tracks.clear();
    state.tracksRev++;
    return;
  }
  update({ date });
  const run = async () => {
    try {
      const d = await api.day(trip.id, date);
      if (state.trip?.id === trip.id && state.date === date) applyDay(d, true);
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 404)) console.warn('day', e);
    }
  };
  dayLoading = run().finally(() => { dayLoading = null; });
  return dayLoading;
}

let topUpTimer: number | null = null;
let toppingUp = false;
let topUpAgain = false;
function topUpSoon(delay = 1200) {
  if (topUpTimer !== null) return;
  topUpTimer = window.setTimeout(async () => {
    topUpTimer = null;
    if (toppingUp) { topUpAgain = true; return; }
    if (dayLoading) await dayLoading;
    const { trip, date, cursor } = state;
    if (!trip || !date) return;
    if (!cursor) { void loadDay(); return; }
    toppingUp = true;
    try {
      const d = await api.day(trip.id, date, cursor);
      if (state.trip?.id === trip.id && state.date === date) applyDay(d, false);
    } catch (e) {
      console.warn('top up', e);
    } finally {
      toppingUp = false;
      if (topUpAgain) { topUpAgain = false; topUpSoon(); }
    }
  }, delay);
}

let snapshots = 0;
function onEvent(e: StreamEvent) {
  switch (e.type) {
    case 'snapshot': {
      if (e.server_time) state.clockSkew = e.server_time - Date.now();
      if (e.riders) { state.riders.clear(); for (const r of e.riders) state.riders.set(r.id, r); }
      if (e.last_seen) { state.lastSeen.clear(); for (const ls of e.last_seen) state.lastSeen.set(ls.rider_id, ls); }
      snapshots++;
      if (e.trip) void useTrip(e.trip);
      // After a reconnect we may have missed pings: fetch what landed meanwhile.
      if (snapshots > 1) topUpSoon(300);
      changed();
      break;
    }
    case 'ping': {
      const ls = e.ping;
      if (!ls) break;
      const cur = state.lastSeen.get(ls.rider_id);
      if (cur && ls.t < cur.t && ls.stale === cur.stale) break;
      state.lastSeen.set(ls.rider_id, ls);
      const f = ls.fix;
      if (f && state.trip && state.date && localDate(f.t, state.trip.resort.timezone) === state.date) {
        mergeTrack(ls.rider_id, { t: [f.t], lat: [f.lat], lon: [f.lon], alt: [f.alt ?? null], spd: [f.spd ?? null] });
      }
      changed();
      break;
    }
    case 'rider': {
      if (e.rider) { state.riders.set(e.rider.id, e.rider); changed(); }
      break;
    }
    case 'day_updated': {
      if (state.trip && e.trip_id === state.trip.id && e.date === state.date) topUpSoon();
      break;
    }
    default:
      // media, messages and events arrive in phase 2.
      break;
  }
}

export async function startLive() {
  const stream = new LiveStream({ onEvent, onStatus: (s) => update({ stream: s }) });
  stream.start();
  onTokenChange(() => stream.reconnectNow());

  // The stream's snapshot names the current trip; the trip list covers the
  // time before it arrives and days with no current trip.
  try {
    const { trips } = await api.trips();
    if (!state.trip) {
      const t = pickTrip(trips);
      if (t) await useTrip(t);
      else if (!state.trip) update({ phase: 'no-trip' });
    }
  } catch (e) {
    console.warn('trips', e);
    if (!state.trip) update({ phase: 'error' });
  }

  // Roll over to the next day at local midnight; refresh "x min ago" labels.
  setInterval(() => {
    if (state.trip && state.date && localDate(serverNow(), state.trip.resort.timezone) !== state.date) void loadDay();
    changed();
  }, 30_000);
}
