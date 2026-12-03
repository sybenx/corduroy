import type { Trip } from '../api';
import { useEffect } from 'preact/hooks';
import { loadResorts, lookAround, openTrip, showDay } from '../live';
import { isLive, serverNow, update } from '../store';
import { dayName, localDate, rangeLabel } from '../time';
import { Avatar, useEscape, useStore } from './common';
import { IconChevron, IconDownload, IconMore, IconShare } from './icons';

const todayFor = (t: Trip) => localDate(serverNow(), t.resort.timezone);

/**
 * The top bar: resort and day (opens the day picker), a Live/Paused/Offline
 * pill, Share, and You (joined) or More (watching).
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
  const ready = s.phase === 'ready' || s.phase === 'no-trip';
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
      {ready && (
        <button class="round-btn" aria-label="Share the mountain" onClick={() => update({ panel: 'invite' })}><IconShare size={18} /></button>
      )}
      {s.me ? (
        <button class="me" aria-label={`You (${s.me.rider.name})`} onClick={() => update({ panel: 'you' })}><Avatar r={s.me.rider} size={30} /></button>
      ) : ready ? (
        <button class="round-btn" aria-label="More" onClick={() => update({ panel: 'watchmenu' })}><IconMore size={20} /></button>
      ) : null}
    </header>
  );
}

/** The picker under the resort name: every trip (newest first) and its ride days. */
export function DayPicker() {
  const s = useStore();
  useEscape(() => update({ panel: null }), s.panel === 'days');
  useEffect(() => { if (s.panel === 'days' && !s.resorts.length) void loadResorts(); }, [s.panel]);
  if (s.panel !== 'days') return null;
  const pick = (t: Trip, d: string) => {
    update({ panel: null });
    if (t.id === s.trip?.id) { if (d !== s.date) void showDay(d); }
    else openTrip(t, d);
  };
  return (
    <>
      <div class="scrim clear" onClick={() => update({ panel: null })} />
      <div class="popover glass" role="dialog" aria-label="Trips and days">
        {s.trips.map((t) => {
          const today = todayFor(t);
          const shown = t.id === s.trip?.id;
          const days = [...(shown ? s.days : t.days)].reverse();
          return (
            <section key={t.id} class={`trip${shown ? ' is-on' : ''}`} aria-label={t.resort.name}>
              <div class="trip-head">
                <b>{t.resort.name}</b>
                <small>{rangeLabel(t.start_date, t.end_date, today)}</small>
              </div>
              <div role="listbox" aria-label={`Days at ${t.resort.name}`}>
                {days.map((d) => {
                  const on = shown && d === s.date;
                  const isLiveDay = t.status === 'current' && d === today;
                  return (
                    <button key={d} role="option" aria-selected={on} class={`day-row${on ? ' is-on' : ''}`} onClick={() => pick(t, d)}>
                      <span>{dayName(d, today, 'long')}</span>
                      {isLiveDay && <small class="pill live"><i />Live</small>}
                    </button>
                  );
                })}
              </div>
              {shown && s.mediaZipUrl && (
                <a class="day-download" href={s.mediaZipUrl} download>
                  <IconDownload size={18} /> Save this day's {s.media.size === 1 ? 'photo' : `${s.media.size} photos and videos`}
                </a>
              )}
            </section>
          );
        })}
        {s.resorts.length > 0 && (
          <section class="trip resorts" aria-label="Resorts">
            <div class="trip-head"><b>Resorts</b><small>Look around</small></div>
            {s.resorts.map((r) => {
              const on = !s.trip && s.lookResort === r.id;
              return (
                <button key={r.id} class={`day-row${on ? ' is-on' : ''}`} aria-pressed={on} onClick={() => { update({ panel: null }); lookAround(r.id); }}>
                  <span>{r.name}</span>
                  {r.hidden && <small class="muted">Hidden</small>}
                </button>
              );
            })}
          </section>
        )}
      </div>
    </>
  );
}
