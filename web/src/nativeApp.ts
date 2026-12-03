// The bridge to the Android app. Inside the app the map runs in a WebView
// with `window.CorduroyApp` (native methods, all strings in and out); in a
// plain browser there is none and the map is for watching.
//
// Native side (the Android app implements these exact names):
//   CorduroyApp.trackerState(): string     JSON TrackerUiState (below)
//   CorduroyApp.start()                    Start skiing
//   CorduroyApp.stop()                     Cancel while waiting, or Stop for today
//   CorduroyApp.startAnyway()              keep recording below the battery stop level, for the rest of the day
//   CorduroyApp.openLocationSettings()
//   CorduroyApp.openSetup()                the one-time permissions screen
//   CorduroyApp.openStatus(resortId)       the resort's run status page
//   CorduroyApp.joined(token, riderId)     after joining on the web screens
//   CorduroyApp.signOut()
//   CorduroyApp.appInfo(): string          JSON AppInfo (below), for the app's rows in You
//   CorduroyApp.setCellUpload(on)          "true" / "false"
//   CorduroyApp.allowPhotos(), shareLog(), installUpdate()
// The app calls `window.Corduroy.onTrackerState(json)` whenever the state
// changes and once after the page loads, and `window.Corduroy.setToken(token)`
// or `window.Corduroy.clearToken()` (auth.ts) on load and after a 401.
import { state, update } from './store';

export type TrackerPhase = 'idle' | 'waiting' | 'recording' | 'paused' | 'stopped';
export type TrackerStopReason = 'boundary' | 'day_over' | 'user' | 'low_battery' | 'location_off';

export interface TrackerUiState {
  v: 1;
  state: TrackerPhase;
  resort_id: string | null;
  since_ms: number | null;
  stop_reason: TrackerStopReason | null;
  stopped_at_ms: number | null;
  battery_pct: number | null;
  charging: boolean;
  low_power: boolean;
  day_ends_at_ms: number | null;
  setup_needed: boolean;
}

/** The Android app's own details, for its rows in You. */
export interface AppInfo {
  v: 1;
  version_name: string;
  version_code: number;
  update_line: string | null;
  update_needs_tap: boolean;
  photos_allowed: boolean;
  cell_upload: boolean;
  server: string;
  unsent_points: number;
  set_aside_points: number;
}

interface NativeApp {
  appInfo?(): string;
  setCellUpload?(on: string): void;
  allowPhotos?(): void;
  shareLog?(): void;
  installUpdate?(): void;
  trackerState?(): string;
  start?(): void;
  stop?(): void;
  startAnyway?(): void;
  openLocationSettings?(): void;
  openSetup?(): void;
  openStatus?(resortId: string): void;
  joined?(token: string, riderId: string): void;
  signOut?(): void;
}

function native(): NativeApp | null {
  return (window as unknown as { CorduroyApp?: NativeApp }).CorduroyApp ?? null;
}

/** Running inside the Android app (it records; the browser only watches). */
export function inApp(): boolean {
  return !!native();
}

const PHASES: TrackerPhase[] = ['idle', 'waiting', 'recording', 'paused', 'stopped'];

/** Read a TrackerUiState from the app's JSON; anything unreadable is null. */
export function parseTrackerState(json: unknown): TrackerUiState | null {
  let o: Record<string, unknown>;
  try { o = typeof json === 'string' ? JSON.parse(json) : (json as Record<string, unknown>); } catch { return null; }
  if (!o || typeof o !== 'object' || !PHASES.includes(o.state as TrackerPhase)) return null;
  const num = (x: unknown) => (typeof x === 'number' && isFinite(x) ? x : null);
  const str = (x: unknown) => (typeof x === 'string' && x ? x : null);
  return {
    v: 1,
    state: o.state as TrackerPhase,
    resort_id: str(o.resort_id),
    since_ms: num(o.since_ms),
    stop_reason: (str(o.stop_reason) as TrackerStopReason | null),
    stopped_at_ms: num(o.stopped_at_ms),
    battery_pct: num(o.battery_pct),
    charging: o.charging === true,
    low_power: o.low_power === true,
    day_ends_at_ms: num(o.day_ends_at_ms),
    setup_needed: o.setup_needed === true,
  };
}

function setTracker(t: TrackerUiState | null) {
  if (!t) return;
  update({ tracker: t });
}

/** Hook `window.Corduroy.onTrackerState` up and read the state once. Call after initToken(). */
export function installNativeBridge() {
  const w = window as unknown as { Corduroy?: Record<string, unknown> };
  w.Corduroy = { ...(w.Corduroy ?? {}), onTrackerState: (json: string) => setTracker(parseTrackerState(json)) };
  const app = native();
  if (app?.trackerState) {
    try { setTracker(parseTrackerState(app.trackerState())); } catch (e) { console.warn('trackerState', e); }
  }
}

function call(name: keyof NativeApp, ...args: string[]): boolean {
  const app = native();
  const f = app?.[name] as ((...a: string[]) => void) | undefined;
  if (!f) return false;
  try { f.apply(app, args); return true; } catch (e) { console.warn(name, e); return false; }
}

/** Start skiing. A phone that still needs its one-time permissions goes to that screen first. */
export function startSkiing() {
  if (state.tracker?.setup_needed && call('openSetup')) return;
  call('start');
}
export const stopSkiing = () => call('stop');
export const startAnyway = () => call('startAnyway');
export const openLocationSettings = () => call('openLocationSettings');
export const openSetup = () => call('openSetup');
export const openStatusInApp = (resortId: string) => call('openStatus', resortId);
export const tellJoined = (token: string, riderId: string) => call('joined', token, riderId);
export const tellSignedOut = () => call('signOut');

/** The app's details (version, update, photo access, mobile data uploads, points not sent yet), or null outside the app. */
export function appInfo(): AppInfo | null {
  const app = native();
  if (!app?.appInfo) return null;
  try {
    const o = JSON.parse(app.appInfo());
    return o && typeof o === 'object' ? (o as AppInfo) : null;
  } catch (e) { console.warn('appInfo', e); return null; }
}
export const setCellUpload = (on: boolean) => call('setCellUpload', on ? 'true' : 'false');
export const allowPhotos = () => call('allowPhotos');
export const shareLog = () => call('shareLog');
export const installUpdate = () => call('installUpdate');
