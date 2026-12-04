import { openStatusPage } from '../live';
import { isLive, update } from '../store';
import { dayName, rangeLabel } from '../time';
import { useStore } from './common';
import { TopBarActions } from './EntryScreens';
import { IconChevron, IconLift } from './icons';
import { statusUrl } from './RunsLifts';

/**
 * The top bar: resort and day (opens the day picker), a Live/Paused/Offline
 * pill, then the entry screens' buttons (Share, and You or More).
 */
export function TopBar() {
  const s = useStore();
  const looking = !s.trip && s.lookResort ? s.resorts.find((r) => r.id === s.lookResort) : undefined;
  const name = s.trip?.resort.name ?? looking?.name ?? (s.phase === 'loading' ? '' : 'Hesh');
  const live = isLive() && !!s.date && s.date === s.today;
  const tr = s.tracker;
  let pill: { cls: string; text: string } | null = null;
  if (!s.online) pill = { cls: 'pill warn', text: 'Offline' };
  else if (s.stream === 'retrying') pill = { cls: 'pill warn', text: 'Reconnecting' };
  else if (tr && tr.stop_reason === 'location_off' && tr.state !== 'idle') pill = { cls: 'pill warn', text: 'Paused' };
  else if (tr && tr.state === 'stopped') pill = null;
  else if (s.stream === 'live' && live) pill = { cls: 'pill live', text: 'Live' };
  const canPick = s.trips.length > 0 || s.resorts.length > 1;
  let sub = '';
  if (s.date && s.trip) sub = s.trip.status === 'past' ? `${dayName(s.date, s.today, 'short')} · ${rangeLabel(s.trip.start_date, s.trip.end_date, s.today)}` : dayName(s.date, s.today, 'short');
  else if (s.phase === 'no-trip') sub = 'Nothing yet';
  else if (!s.trip && s.lookResort) sub = 'Looking around';
  else if (s.phase === 'loading') sub = 'Loading map';
  // What's open today, one tap from the map (also in the mountain menu).
  const pkg = s.pkg;
  const st = s.resortStatus && s.resortStatus.resort_id === pkg?.resort.id ? s.resortStatus : null;
  const url = pkg && !st ? statusUrl() : null;
  let open: { text: string; go: () => void } | null = null;
  if (st && (st.runs.length || st.lifts.length)) {
    const runs = st.runs.length ? `${st.runs.filter((r) => r.open).length} of ${st.runs.length} runs open` : '';
    const lifts = st.lifts.length ? `${st.lifts.filter((l) => l.status === 'open').length} of ${st.lifts.length} lifts` : '';
    open = { text: [runs, lifts].filter(Boolean).join(' · '), go: () => update({ panel: s.panel === 'status' ? null : 'status' }) };
  } else if (pkg && url) {
    open = { text: "See what's open today", go: () => openStatusPage(pkg.resort.id, url) };
  }
  return (
    <header class={open ? 'topbar glass two' : 'topbar glass'}>
      <div class="topbar-row">
      <button class="topbar-text" disabled={!canPick} onClick={() => update({ panel: s.panel === 'days' ? null : 'days' })}
        aria-haspopup="dialog" aria-expanded={s.panel === 'days'} aria-label="Pick a day">
        <span class="topbar-title">{name || ' '}</span>
        <span class="topbar-sub">
          {sub}
          {canPick && <IconChevron size={14} dir={s.panel === 'days' ? 'up' : 'down'} />}
        </span>
      </button>
      {pill && <span class={pill.cls}><i />{pill.text}</span>}
      <TopBarActions />
      </div>
      {open && (
        <button class="topbar-open" onClick={open.go}>
          <IconLift size={15} />
          <span>{open.text}</span>
          <IconChevron size={13} dir="right" />
        </button>
      )}
    </header>
  );
}
