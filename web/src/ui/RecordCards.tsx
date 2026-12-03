// Recording, inside the Android app: cards over the map for each state of
// this phone's tracker. Start skiing (MapStart), Waiting, AutoStopped at the
// bottom; BatterySaver, BatteryStop and LocationOff under the top bar;
// StopConfirm as a dialog (opened from You with askToStop()).
import { inApp, openLocationSettings, startAnyway, startSkiing, stopSkiing, type TrackerUiState } from '../nativeApp';
import { state, update } from '../store';
import { useEscape, useStore } from './common';
import { fmt } from './format';
import { IconCheck, IconLocationOff } from './icons';

/** The resort this phone records at, else the one on the map. */
function resortName(t: TrackerUiState | null): string | null {
  const id = t?.resort_id;
  if (id) {
    const r = state.resorts.find((x) => x.id === id) ?? (state.trip?.resort.id === id ? state.trip.resort : null) ?? (state.pkg?.resort.id === id ? state.pkg.resort : null);
    if (r) return r.name;
  }
  return state.pkg?.resort.name ?? null;
}

// When Start was last tapped here: a stop that comes back right after it is
// the app refusing to start (every resort closed, or the battery too low).
let startTappedAt = 0;
function tapStart() {
  startTappedAt = Date.now();
  startSkiing();
}

const dismiss = (key: string) => {
  state.dismissed.add(key);
  update({});
};

/** Which bottom card the tracker wants instead of the timeline, if any. */
export function recordingBottom(): 'start' | 'waiting' | 'stopped' | null {
  const t = state.tracker;
  if (!inApp() || !t) return null;
  if (t.state === 'waiting') return 'waiting';
  if (t.state === 'stopped' && (t.stop_reason === 'day_over' || t.stop_reason === 'boundary') && !state.dismissed.has(`auto:${t.stopped_at_ms}`)) return 'stopped';
  if (t.state === 'idle') return 'start';
  if (t.state === 'stopped') {
    // Stopped for low battery: the top card says so first; after OK, Start.
    if (t.stop_reason === 'low_battery' && !state.dismissed.has(`bstop:${t.stopped_at_ms}`)) return null;
    if (t.stop_reason === 'location_off') return null;
    return 'start';
  }
  return null;
}

/** MapStart: Start skiing. */
export function StartCard() {
  const s = useStore();
  const name = resortName(s.tracker);
  return (
    <div class="rec-body">
      <button class="start-btn" onClick={tapStart}><i aria-hidden="true" />Start skiing</button>
      <p class="rec-note">Tap it from anywhere. It begins when you reach {name ?? 'a mountain'} and stops on its own.</p>
    </div>
  );
}

/** Waiting: started away from every resort. Cancel sits in the row. */
export function WaitingCard() {
  return (
    <div class="rec-row">
      <span class="wait-dot" aria-hidden="true"><i /><i /></span>
      <span class="grow-col">
        <b class="rec-title">Ready when you get there</b>
        <small class="rec-text">Recording begins when you reach a mountain.</small>
      </span>
      <button class="btn small" onClick={stopSkiing}>Cancel</button>
    </div>
  );
}

/** AutoStopped: the lifts closed, or the rider left the resort. */
export function AutoStoppedCard() {
  const s = useStore();
  const t = s.tracker!;
  const at = t.stopped_at_ms ?? t.since_ms;
  const refused = t.stop_reason === 'day_over' && !!startTappedAt && (t.stopped_at_ms ?? 0) >= startTappedAt - 5000;
  if (refused) {
    return (
      <div class="rec-body">
        <div class="rec-row bare">
          <span class="rec-ico"><IconCheck size={20} /></span>
          <span class="grow-col">
            <b class="rec-title">The lifts are closed for today</b>
            <small class="rec-text">Every mountain has closed for the day. Tap Start skiing tomorrow and Hesh takes it from there.</small>
          </span>
        </div>
        <div class="card-actions bare">
          <button class="btn primary" onClick={() => { dismiss(`auto:${t.stopped_at_ms}`); update({ panel: 'summary' }); }}>See your day</button>
          <button class="btn" onClick={() => dismiss(`auto:${t.stopped_at_ms}`)}>OK</button>
        </div>
      </div>
    );
  }
  const why = t.stop_reason === 'boundary'
    ? `You left ${resortName(t) ?? 'the resort'}, so Hesh stopped on its own.`
    : 'The lifts closed, so Hesh stopped on its own.';
  return (
    <div class="rec-body">
      <div class="rec-row bare">
        <span class="rec-ico"><IconCheck size={20} /></span>
        <span class="grow-col">
          <b class="rec-title">{at ? `Recording stopped at ${fmt.clock(at)}` : 'Recording stopped'}</b>
          <small class="rec-text">{why} Still skiing? Start again.</small>
        </span>
      </div>
      <div class="card-actions bare">
        <button class="btn primary" onClick={() => { dismiss(`auto:${t.stopped_at_ms}`); update({ panel: 'summary' }); }}>See your day</button>
        <button class="btn" onClick={tapStart}>Start again</button>
      </div>
    </div>
  );
}

function Battery({ pct }: { pct: number | null }) {
  const w = Math.max(1, Math.round(((pct ?? 10) / 100) * 13));
  return (
    <svg width="18" height="11" viewBox="0 0 20 12" aria-hidden="true">
      <rect x="0.75" y="0.75" width="16.5" height="10.5" rx="2.6" fill="none" stroke="currentColor" stroke-opacity=".45" stroke-width="1.5" />
      <rect x="18.3" y="4" width="1.4" height="4" rx=".6" fill="currentColor" opacity=".45" />
      <rect x="2.5" y="2.5" width={w} height="7" rx="1.3" fill="var(--alert-red)" />
    </svg>
  );
}

/** "every 30 seconds": the battery saver's fix interval, from the server's tunables. */
function every(ms: number | undefined): string | null {
  if (!ms) return null;
  const s = Math.round(ms / 1000);
  if (s <= 1) return 'every second';
  if (s < 60) return `every ${s} seconds`;
  const m = Math.round(s / 60);
  return m === 1 ? 'every minute' : `every ${m} minutes`;
}

/** The card under the top bar, when this phone's tracker has news. */
export function TopRecordCard() {
  const s = useStore();
  const t = s.tracker;
  if (!inApp() || !t) return null;
  // Location turned off: the dot stopped where it was.
  if (t.stop_reason === 'location_off' && (t.state === 'paused' || t.state === 'stopped' || t.state === 'recording')) {
    const at = t.stopped_at_ms ?? t.since_ms;
    return (
      <section class="top-card glass" role="status">
        <div class="rec-row bare">
          <span class="rec-ico alert"><IconLocationOff size={20} /></span>
          <span class="grow-col">
            <b class="rec-title">{at ? `Your dot stopped at ${fmt.clock(at)}` : 'Your dot stopped'}</b>
            <small class="rec-text">Location got turned off on this phone. Turn it back on and Hesh picks up where you left off.</small>
          </span>
        </div>
        <div class="card-actions bare">
          <button class="btn primary" onClick={openLocationSettings}>Turn on location</button>
          <button class="btn" onClick={stopSkiing}>Done for today</button>
        </div>
      </section>
    );
  }
  // Stopped at the battery stop level.
  if (t.state === 'stopped' && t.stop_reason === 'low_battery') {
    const key = `bstop:${t.stopped_at_ms}`;
    if (s.dismissed.has(key)) return null;
    return (
      <section class="top-card glass" role="status">
        <div class="rec-row bare">
          <span class="rec-ico alert"><Battery pct={t.battery_pct} /></span>
          <span class="grow-col">
            <b class="rec-title">{t.battery_pct != null ? `Recording stopped at ${t.battery_pct}%` : 'Recording stopped, battery low'}</b>
            <small class="rec-text">So you still have enough battery to call or text. Charge up and tap Start, or keep going anyway.</small>
          </span>
        </div>
        <div class="card-actions bare">
          <button class="btn" onClick={() => { dismiss(key); startAnyway(); }}>Start anyway</button>
          <button class="btn primary" onClick={() => dismiss(key)}>OK</button>
        </div>
      </section>
    );
  }
  // Battery saver: fewer fixes so the phone lasts the day.
  if ((t.state === 'recording' || t.state === 'paused') && t.low_power && !t.charging) {
    const key = `saver:${t.since_ms ?? s.today}`;
    if (s.dismissed.has(key)) return null;
    const tun = s.tunables;
    const slow = every(tun?.battery_low_fix_interval_ms);
    const fast = every(tun?.fix_interval_ms);
    const how = slow && fast ? `Your dot now moves ${slow} instead of ${fast}, so the phone lasts the day.` : 'Your dot now moves less often, so the phone lasts the day.';
    return (
      <section class="top-card glass" role="status">
        <div class="rec-row bare">
          <span class="rec-ico warn"><Battery pct={t.battery_pct} /></span>
          <span class="grow-col">
            <b class="rec-title">{t.battery_pct != null ? `Saving battery at ${t.battery_pct}%` : 'Saving battery'}</b>
            <small class="rec-text">{how}</small>
          </span>
        </div>
        <div class="card-actions bare">
          <button class="btn primary" onClick={() => dismiss(key)}>Got it</button>
        </div>
      </section>
    );
  }
  return null;
}

/** Open "Done for the day?" (from You's Stop). */
export function askToStop() {
  update({ panel: 'stop' });
}

/** StopConfirm: Hesh stops on its own, so stopping by hand is for heading home early. */
export function StopConfirm() {
  const s = useStore();
  const open = s.panel === 'stop';
  const keep = () => update({ panel: 'you' });
  useEscape(keep, open);
  if (!open) return null;
  const name = resortName(s.tracker) ?? 'the resort';
  return (
    <>
      <div class="scrim" onClick={keep} />
      <section class="dialog glass stop-confirm" role="alertdialog" aria-label="Done for the day?">
        <div class="dialog-body">
          <h2 class="dialog-title">Done for the day?</h2>
          <p>Hesh already stops on its own when you leave {name} or the lifts close, and pauses while you're at lunch. Stop now only if you're heading home early.</p>
          <button class="btn big primary" onClick={keep}>Keep recording</button>
          <button class="btn big" onClick={() => { stopSkiing(); update({ panel: null }); }}>Stop for today</button>
        </div>
      </section>
    </>
  );
}
