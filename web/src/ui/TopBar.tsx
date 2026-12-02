import { showDay } from '../live';
import { isLive, state, update } from '../store';
import { dayName } from '../time';
import { Avatar, useEscape, useStore } from './common';
import { IconChevron, IconDownload } from './icons';

export function TopBar() {
  const s = useStore();
  const name = s.trip?.resort.name ?? (s.phase === 'loading' ? '' : 'Corduroy');
  const live = isLive() && s.date === s.today;
  let pill: { cls: string; text: string } | null = null;
  if (!s.online) pill = { cls: 'pill warn', text: 'Offline' };
  else if (s.stream === 'retrying') pill = { cls: 'pill warn', text: 'Reconnecting' };
  else if (s.stream === 'live' && live) pill = { cls: 'pill live', text: 'Live' };
  const canPick = s.days.length > 0;
  return (
    <header class="topbar glass">
      <button class="topbar-text" disabled={!canPick} onClick={() => update({ panel: s.panel === 'days' ? null : 'days' })}
        aria-haspopup="listbox" aria-expanded={s.panel === 'days'}>
        <span class="topbar-title">{name || ' '}</span>
        <span class="topbar-sub">
          {s.date ? dayName(s.date, s.today, 'short') : s.phase === 'loading' ? 'Loading map' : ''}
          {canPick && <IconChevron size={14} dir={s.panel === 'days' ? 'up' : 'down'} />}
        </span>
      </button>
      {pill && <span class={pill.cls}><i />{pill.text}</span>}
      {s.me ? (
        <span class="me" title={`You are ${s.me.rider.name}`}><Avatar r={s.me.rider} size={30} /></span>
      ) : s.phase === 'ready' ? (
        <button class="join-btn" onClick={() => update({ panel: 'join' })}>Join</button>
      ) : null}
    </header>
  );
}

export function DayPicker() {
  const s = useStore();
  useEscape(() => update({ panel: null }), s.panel === 'days');
  if (s.panel !== 'days') return null;
  const pick = (d: string) => { update({ panel: null }); if (d !== s.date) void showDay(d); };
  const days = [...s.days].reverse();
  return (
    <>
      <div class="scrim clear" onClick={() => update({ panel: null })} />
      <div class="popover glass" role="listbox" aria-label="Pick a day">
        <div class="popover-title">{state.trip?.resort.name}</div>
        {days.map((d) => (
          <button key={d} role="option" aria-selected={d === s.date} class={`day-row${d === s.date ? ' is-on' : ''}`} onClick={() => pick(d)}>
            <span>{dayName(d, s.today, 'long')}</span>
            {d === s.today && <small class="pill live"><i />Live</small>}
          </button>
        ))}
        {s.mediaZipUrl && (
          <a class="day-download" href={s.mediaZipUrl} download>
            <IconDownload size={18} /> Save this day's {s.media.size === 1 ? 'photo' : `${s.media.size} photos and videos`}
          </a>
        )}
      </div>
    </>
  );
}
