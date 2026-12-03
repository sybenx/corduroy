// STAND-IN for the web entry builder's ui/EntryScreens.tsx, which replaces
// this whole file at merge (same exports). It mounts today's entry pieces so
// the map side runs on its own. Each shows itself when state.panel names it:
//   'days' DayPicker, 'join' Join, 'you' YouSheet. The entry builder adds
//   'invite', 'watch-menu', 'garmin' and 'summary'.
// `onStop` is You's Stop button; App passes askToStop (StopConfirm).
import { useEffect } from 'preact/hooks';
import type { Trip } from '../api';
import { loadResorts, lookAround, openTrip, showDay } from '../live';
import { serverNow, update } from '../store';
import { dayName, localDate, rangeLabel } from '../time';
import { Avatar, useEscape, useStore } from './common';
import { IconDownload, IconMore, IconShare } from './icons';
import { Join } from './Join';
import { YouSheet } from './YouSheet';

export function EntryScreens(_: { onStop?: () => void }) {
  return (
    <>
      <DayPicker />
      <Join />
      <YouSheet />
    </>
  );
}

/** The top bar's right end: Share, then You (joined) or More (watching). */
export function TopBarActions() {
  const s = useStore();
  if (s.phase !== 'ready' && s.phase !== 'no-trip' && !s.me) return null;
  return (
    <>
      <button class="round-btn" aria-label="Share the mountain" onClick={() => update({ panel: s.panel === 'invite' ? null : 'invite' })}><IconShare size={18} /></button>
      {s.me ? (
        <button class="me" aria-label={`You (${s.me.rider.name})`} onClick={() => update({ panel: 'you' })}><Avatar r={s.me.rider} size={30} /></button>
      ) : (
        <button class="round-btn" aria-label="More" onClick={() => update({ panel: s.panel === 'watch-menu' ? null : 'watch-menu' })}><IconMore size={20} /></button>
      )}
    </>
  );
}

const todayFor = (t: Trip) => localDate(serverNow(), t.resort.timezone);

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
