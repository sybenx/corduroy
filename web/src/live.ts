// Wires the server to the store: picks the trip, loads the resort and the
// chosen day, follows the live stream, tops the day up when late data lands,
// and keeps chat and photos current.
import { api, HttpError, uuid, type Day, type Media, type Message, type StreamEvent, type Trip } from './api';
import { getToken, onTokenChange } from './auth';
import { LiveStream } from './stream';
import { changed, mergeTrack, serverNow, state, update, type ChatItem } from './store';
import { refitIfUntouched, showResort } from './map/map';
import { cachePackage, setPrimer } from './offline';
import { keepTrying } from './retry';
import { localDate, tripDays } from './time';

export { localDate };

function pickTrip(trips: Trip[]): Trip | null {
  return (
    trips.find((t) => t.status === 'current') ??
    [...trips].filter((t) => t.status === 'upcoming').sort((a, b) => a.start_date.localeCompare(b.start_date))[0] ??
    trips[0] ??
    null
  );
}

// The last trip list, so the map opens with no signal even where the
// service worker has nothing (first visit, plain http).
const TRIPS_KEY = 'corduroy.trips';
function saveTrips(trips: Trip[]) {
  try { localStorage.setItem(TRIPS_KEY, JSON.stringify(trips)); } catch { /* fine */ }
}
function savedTrips(): Trip[] | null {
  try { const t = JSON.parse(localStorage.getItem(TRIPS_KEY) ?? 'null'); return Array.isArray(t) ? t : null; } catch { return null; }
}

function todayOf(trip: Trip) {
  return localDate(serverNow(), trip.resort.timezone);
}

function refreshDays() {
  const trip = state.trip;
  if (!trip) return;
  const today = todayOf(trip);
  state.today = today;
  state.days = tripDays(trip.start_date, trip.end_date, today);
}

let resortShown: string | null = null;
async function useTrip(trip: Trip) {
  const same = state.trip?.id === trip.id;
  update({ trip, phase: 'ready' });
  refreshDays();
  if (resortShown !== trip.resort.id) {
    const id = trip.resort.id;
    resortShown = id;
    // Retried until it works: a failed first load must not leave a blank map.
    void keepTrying(async () => {
      const pkg = await api.pkg(id);
      if (resortShown !== id) return;
      update({ pkg });
      await showResort(pkg);
      cachePackage(pkg);
    }, { label: 'resort package', stillWanted: () => resortShown === id });
  }
  if (!same || !state.date) {
    // Today when it is a trip day, else the trip's last day so far.
    const today = state.today!;
    const date = state.days.includes(today) ? today : state.days[state.days.length - 1] ?? today;
    void showDay(date);
  }
}

function upsertMedia(m: Media) {
  if (!state.trip || !state.date) return;
  if (localDate(m.taken_at, state.trip.resort.timezone) !== state.date) return;
  state.media.set(m.id, m);
}

function addMessages(list: Message[]) {
  for (const m of list) state.messages.set(m.id, { ...m });
}

function applyDay(d: Day, full: boolean) {
  for (const r of d.riders) state.riders.set(r.id, r);
  if (full) {
    state.tracks.clear();
    state.segments.clear();
    state.events.clear();
    state.media.clear();
    state.stats.clear();
  }
  for (const tr of d.tracks) {
    // `full` (contract 0.2.6): the rider's track changed other than by new
    // points (a Garmin import replaced phone fixes); replace, don't merge.
    if (tr.full) { state.tracks.delete(tr.rider_id); state.tracksRev++; }
    mergeTrack(tr.rider_id, tr);
  }
  for (const s of d.stats) state.stats.set(s.rider_id, s);
  // Segments come in full for every rider with new data.
  const segs = new Map<string, typeof d.segments>();
  for (const s of d.segments) (segs.get(s.rider_id) ?? segs.set(s.rider_id, []).get(s.rider_id)!).push(s);
  for (const [id, list] of segs) state.segments.set(id, list.sort((a, b) => a.start - b.start));
  for (const e of d.events) {
    // Top-ups carry new and changed events: replace by id.
    const list = state.events.get(e.rider_id) ?? [];
    const i = list.findIndex((x) => x.id === e.id);
    if (i >= 0) list[i] = e; else list.push(e);
    list.sort((a, b) => a.t - b.t);
    state.events.set(e.rider_id, list);
  }
  for (const m of d.media) state.media.set(m.id, m);
  for (const id of d.removed_media ?? []) state.media.delete(id);
  addMessages(d.messages);
  state.mediaZipUrl = d.media_zip_url;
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

let dayReq = 0;
let dayLoading: Promise<void> | null = null;

/** Show a day of the trip. Today opens live; a past day opens at its end. */
export async function showDay(date: string) {
  const trip = state.trip;
  if (!trip) return;
  refreshDays();
  const req = ++dayReq;
  const isToday = date === state.today;
  update({ date, cursor: null, dayLoading: true, viewTime: null, selected: null, following: false });
  state.tracks.clear();
  state.segments.clear();
  state.events.clear();
  state.media.clear();
  state.stats.clear();
  state.mediaZipUrl = null;
  state.tracksRev++;
  if (date < trip.start_date || date > trip.end_date) {
    update({ dayLoading: false });
    return;
  }
  const run = async () => {
    try {
      const d = await keepTrying(() => api.day(trip.id, date), { label: 'day', stillWanted: () => req === dayReq });
      if (!d || req !== dayReq) return;
      applyDay(d, true);
      refitIfUntouched();
      if (!isToday) {
        // A past day opens at the end of its last track.
        let end = 0;
        for (const tr of state.tracks.values()) if (tr.t.length) end = Math.max(end, tr.t[tr.t.length - 1]);
        update({ viewTime: end || null });
        if (!end) update({ viewTime: serverNow() - 1 });
      }
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 404)) console.warn('day', e);
    } finally {
      if (req === dayReq) update({ dayLoading: false });
    }
  };
  dayLoading = run().finally(() => { dayLoading = null; });
  return dayLoading;
}

/** Load the shown day again in full, keeping the replay time. */
export async function reloadDay() {
  const { trip, date } = state;
  if (!trip || !date) return;
  const req = dayReq;
  const d = await keepTrying(() => api.day(trip.id, date), { label: 'day', stillWanted: () => req === dayReq });
  if (d && req === dayReq) applyDay(d, true);
}

/** Back to the right-hand end of today. */
export function goLive() {
  if (state.today && state.date !== state.today && state.days.includes(state.today)) void showDay(state.today);
  else update({ viewTime: null });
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
    toppingUp = true;
    const req = dayReq;
    try {
      if (!cursor) {
        // The day never loaded (or was dropped): load it whole.
        await reloadDay();
        return;
      }
      const d = await api.day(trip.id, date, cursor);
      if (req === dayReq) applyDay(d, false);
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
      if (e.riders) { for (const r of e.riders) state.riders.set(r.id, r); }
      if (e.last_seen) { state.lastSeen.clear(); for (const ls of e.last_seen) state.lastSeen.set(ls.rider_id, ls); }
      snapshots++;
      if (e.trip) void useTrip(e.trip);
      // After a reconnect we may have missed pings, chat and photos.
      if (snapshots > 1) { topUpSoon(300); void loadNewMessages(); }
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
    case 'event': {
      const ev = e.event;
      if (!ev || !state.trip || !state.date || localDate(ev.t, state.trip.resort.timezone) !== state.date) break;
      const list = state.events.get(ev.rider_id) ?? [];
      const i = list.findIndex((x) => x.id === ev.id);
      if (i >= 0) list[i] = ev; else list.push(ev);
      list.sort((a, b) => a.t - b.t);
      state.events.set(ev.rider_id, list);
      changed();
      break;
    }
    case 'media': {
      if (e.media) { upsertMedia(e.media); changed(); }
      break;
    }
    case 'media_removed': {
      if (e.media_id) { state.media.delete(e.media_id); if (state.viewer === e.media_id) state.viewer = null; changed(); }
      break;
    }
    case 'message': {
      if (e.message) { addMessages([e.message]); changed(); }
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
  }
}

// ---------------------------------------------------------------- chat

export async function loadNewMessages() {
  try {
    const { messages } = await api.messages();
    addMessages(messages);
    if (messages.length < 50) state.olderMessages = false;
    changed();
  } catch (e) {
    console.warn('messages', e);
  }
}

export async function loadOlderMessages() {
  const oldest = Math.min(...[...state.messages.values()].map((m) => m.t));
  if (!isFinite(oldest)) return loadNewMessages();
  try {
    const { messages } = await api.messages(oldest);
    addMessages(messages);
    if (messages.length < 50) state.olderMessages = false;
    changed();
  } catch (e) {
    console.warn('older messages', e);
  }
}

export async function sendMessage(text: string, retry?: ChatItem) {
  const me = state.me;
  if (!me || !text.trim()) return;
  const item: ChatItem = retry ?? { id: uuid(), rider_id: me.rider.id, t: serverNow(), text: text.trim(), trip_id: state.trip?.id ?? null, pending: true };
  state.messages.set(item.id, { ...item, pending: true, failed: false });
  changed();
  try {
    const saved = await api.postMessage({ id: item.id, t: item.t, text: item.text });
    state.messages.set(saved.id, { ...saved, pending: false, failed: false });
  } catch (e) {
    console.warn('send', e);
    state.messages.set(item.id, { ...item, pending: false, failed: true });
  }
  changed();
}

// ---------------------------------------------------------------- me

export async function loadMe() {
  if (!getToken()) { update({ me: null }); return; }
  // The server's stale threshold, for replay (180 s when unknown).
  api.trackerConfig().then((c) => update({ staleAfterMs: c.tunables.stale_after_s * 1000 }), () => {});
  try {
    const me = await api.me();
    update({ me });
    state.riders.set(me.rider.id, me.rider);
  } catch (e) {
    if (e instanceof HttpError && e.status === 401) update({ me: null });
  }
}

export async function startLive() {
  const stream = new LiveStream({ onEvent, onStatus: (s) => update({ stream: s }) });
  stream.start();
  // A new token (web join, the app handing one over, Corduroy.setToken) can
  // show more: reload the shown day whole, keeping the replay time.
  onTokenChange(() => { stream.reconnectNow(); void loadMe(); void reloadDay(); void loadNewMessages(); });
  window.addEventListener('online', () => update({ online: true }));
  window.addEventListener('offline', () => update({ online: false }));
  void loadMe();
  void loadNewMessages();

  // The stream's snapshot names the current trip; the trip list covers the
  // time before it arrives and days with no current trip.
  setPrimer(() => Promise.all([
    api.trips().then((r) => saveTrips(r.trips)),
    api.messages(),
    api.group(),
    getToken() ? api.me() : null,
    state.trip ? api.pkg(state.trip.resort.id) : null,
    state.trip && state.date ? api.day(state.trip.id, state.date) : null,
  ]));
  const res = await keepTrying(() => api.trips(), {
    label: 'trips',
    stillWanted: () => !state.trip,
    onFail: () => {
      if (state.trip) return;
      const saved = savedTrips();
      const t = saved && pickTrip(saved);
      if (t) void useTrip(t);
      else update({ phase: 'error' });
    },
  });
  if (res) saveTrips(res.trips);
  if (res && !state.trip) {
    const t = pickTrip(res.trips);
    if (t) await useTrip(t);
    else update({ phase: 'no-trip' });
  }

  // Roll over to the next day at local midnight; refresh "x min ago" labels.
  setInterval(() => {
    const trip = state.trip;
    if (trip) {
      const was = state.today;
      refreshDays();
      if (was && state.today !== was && state.date === was && state.viewTime === null) void showDay(state.today!);
    }
    changed();
  }, 30_000);
}
