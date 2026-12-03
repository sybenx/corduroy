import { isLive, update } from '../store';
import { dayName, rangeLabel } from '../time';
import { useStore } from './common';
import { TopBarActions } from './EntryScreens';
import { IconChevron } from './icons';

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
  return (
    <header class="topbar glass">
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
    </header>
  );
}
