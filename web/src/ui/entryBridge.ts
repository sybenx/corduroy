// The entry screens' small wrapper around the Android app's bridge.
//
// When the page runs inside the Android app, `window.CorduroyApp` exists and
// the app pushes its recording state through `window.Corduroy.onTrackerState`.
// In a plain browser none of it exists: callers hide the Stop row and the
// app-only switches.
//
// MERGE NOTE: web/src/nativeApp.ts (the map builder's) owns the bridge. This
// file keeps every call the entry screens make in one place so it can be
// pointed at nativeApp.ts, or replaced by it, at merge.

export type TrackerUiStateName = 'idle' | 'waiting' | 'recording' | 'paused' | 'stopped';

/** The app's recording state, as `Corduroy.onTrackerState(json)` delivers it. */
export interface TrackerUiState {
  v: number;
  state: TrackerUiStateName;
  resort_id?: string | null;
  since_ms?: number | null;
  stop_reason?: string | null;
  stopped_at_ms?: number | null;
  battery_pct?: number | null;
  charging?: boolean | null;
  low_power?: boolean | null;
  day_ends_at_ms?: number | null;
  setup_needed?: boolean | null;
}

/** What the app tells You about itself (`CorduroyApp.appInfo()`). */
export interface AppInfo {
  v: number;
  version_name?: string;
  version_code?: number;
  /** "Up to date", "Update ready", ... as the app words it. */
  update_line?: string | null;
  /** The update waits for a tap (installUpdate). */
  update_needs_tap?: boolean;
  /** Photo access granted: photos never upload without it. */
  photos_allowed?: boolean;
  /** Full-size photos and videos may go over cell data. */
  cell_upload?: boolean;
  server?: string;
  unsent_points?: number;
  set_aside_points?: number;
}

interface AppBridge {
  joined?(token: string, riderId: string): void;
  signOut?(): void;
  openSetup?(): void;
  /** Optional: the app's own device id and name, so a join from the app is the app's device. */
  deviceId?(): string;
  deviceName?(): string;
  /** The app's own settings and state for You, as JSON (AppInfo). */
  appInfo?(): string;
  setCellUpload?(on: boolean): void;
  allowPhotos?(): void;
  shareLog?(): void;
  installUpdate?(): void;
  /** Optional: the system share sheet (a WebView has no navigator.share). */
  share?(text: string): void;
  /** Optional: change the server address (native screen). */
  changeServer?(): void;
}

function bridge(): AppBridge | null {
  return ((window as unknown as { CorduroyApp?: AppBridge }).CorduroyApp) ?? null;
}

/** True inside the Android app's WebView. */
export const inApp = (): boolean => !!bridge();

/** Tell the app a join succeeded; it keeps the token and carries on natively (Setup). */
// signOut(): the app confirms on its own if a track is unsent or recording,
// stops the tracker, clears the rider, calls Corduroy.clearToken() and
// reloads the page root, where the join screens show (EntryScreens).
export function appJoined(token: string, riderId: string): boolean {
  const b = bridge();
  if (!b?.joined) return false;
  try { b.joined(token, riderId); return true; } catch { return false; }
}

/** "Join as someone else" in the app: the app signs out (and asks about anything unsent). */
export function appSignOut(): boolean {
  const b = bridge();
  if (!b?.signOut) return false;
  try { b.signOut(); return true; } catch { return false; }
}

/** "You can do this later from You": the one-time setup lives natively. */
export function appOpenSetup(): boolean {
  const b = bridge();
  if (!b?.openSetup) return false;
  try { b.openSetup(); return true; } catch { return false; }
}

export function appDevice(): { id: string; name: string } | null {
  const b = bridge();
  if (!b?.deviceId) return null;
  try {
    const id = b.deviceId();
    return id ? { id, name: b.deviceName?.() || 'Android phone' } : null;
  } catch { return null; }
}

export function appShare(text: string): boolean {
  const b = bridge();
  if (!b?.share) return false;
  try { b.share(text); return true; } catch { return false; }
}

export const canChangeServer = (): boolean => !!bridge()?.changeServer;
export function appChangeServer() {
  try { bridge()?.changeServer?.(); } catch { /* fine */ }
}

export function appInfo(): AppInfo | null {
  const b = bridge();
  if (!b?.appInfo) return null;
  try { return JSON.parse(b.appInfo()) as AppInfo; } catch { return null; }
}

const call = (f: (b: AppBridge) => void) => { const b = bridge(); if (b) { try { f(b); } catch { /* fine */ } } };
export const appSetCellUpload = (on: boolean) => call((b) => b.setCellUpload?.(on));
export const appAllowPhotos = () => call((b) => b.allowPhotos?.());
export const appShareLog = () => call((b) => b.shareLog?.());
export const appInstallUpdate = () => call((b) => b.installUpdate?.());

// ---------------------------------------------------------------- tracker state

let last: TrackerUiState | null = null;
let installed = false;
const listeners = new Set<(s: TrackerUiState | null) => void>();

function parse(json: unknown): TrackerUiState | null {
  try {
    const o = (typeof json === 'string' ? JSON.parse(json) : json) as TrackerUiState;
    return o && typeof o.state === 'string' ? o : null;
  } catch { return null; }
}

function install() {
  if (installed) return;
  installed = true;
  const w = window as unknown as { Corduroy?: Record<string, unknown> };
  const c = (w.Corduroy ??= {});
  const prev = typeof c.onTrackerState === 'function' ? c.onTrackerState as (j: unknown) => void : null;
  c.onTrackerState = (json: unknown) => {
    try { prev?.(json); } catch { /* the other listener's problem */ }
    last = parse(json);
    listeners.forEach((f) => f(last));
  };
}

/** Follow the app's recording state. Never called in a plain browser's world: it just stays null. */
export function onTrackerState(f: (s: TrackerUiState | null) => void): () => void {
  install();
  listeners.add(f);
  f(last);
  return () => listeners.delete(f);
}
