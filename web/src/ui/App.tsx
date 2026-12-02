import { useEffect, useReducer, useState } from 'preact/hooks';
import type { Rider } from '../api';
import { serverNow, state, subscribe, update } from '../store';
import { fitPoints, fitResort, focusOn, hasTerrain, map } from '../map/map';
import { riderPosition } from '../map/riders';
import { fmt, initials, lookOf, onColor, statusLine, type Look } from './format';
import { IconBattery, IconClose, IconCompass, IconFollow, IconMountain, IconPeople } from './icons';

function useStore() {
  const [, force] = useReducer((n: number, _: number) => n + 1, 0);
  useEffect(() => subscribe(() => force(0)), []);
  return state;
}

const ORDER: Record<Look, number> = { riding: 0, paused: 1, stopped: 2, stale: 3, none: 4 };

function sortedRiders(): Rider[] {
  return [...state.riders.values()].sort((a, b) => {
    const la = lookOf(state.lastSeen.get(a.id)), lb = lookOf(state.lastSeen.get(b.id));
    return ORDER[la] - ORDER[lb] || a.name.localeCompare(b.name);
  });
}

function Avatar({ r, size = 36 }: { r: Rider; size?: number }) {
  const look = lookOf(state.lastSeen.get(r.id));
  return (
    <span class={`av is-${look}`} style={{ '--c': r.color, width: size, height: size, fontSize: size * 0.42 } as never}>
      {r.avatar_url ? <img src={r.avatar_url} alt="" /> : <span style={{ color: onColor(r.color) }}>{initials(r)}</span>}
    </span>
  );
}

function dayLabel(date: string | null): string {
  if (!date) return '';
  const d = new Date(date + 'T12:00:00Z');
  const today = state.trip ? new Intl.DateTimeFormat('en-CA', { timeZone: state.trip.resort.timezone }).format(serverNow()) : null;
  if (date === today) return 'Today';
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function TopBar() {
  const s = useStore();
  const name = s.trip?.resort.name ?? (s.phase === 'loading' ? '' : 'Corduroy');
  const isToday = dayLabel(s.date) === 'Today';
  let pill: { cls: string; text: string } | null = null;
  if (s.stream === 'retrying') pill = { cls: 'pill warn', text: 'Reconnecting' };
  else if (s.stream === 'live' && isToday) pill = { cls: 'pill live', text: 'Live' };
  return (
    <header class="topbar glass">
      <div class="topbar-text">
        <div class="topbar-title">{name || ' '}</div>
        <div class="topbar-sub">{s.date ? dayLabel(s.date) : s.phase === 'loading' ? 'Loading map' : ''}</div>
      </div>
      {pill && <span class={pill.cls}><i />{pill.text}</span>}
    </header>
  );
}

function Controls() {
  const s = useStore();
  const [view, setView] = useState({ bearing: 0, pitch: 0 });
  useEffect(() => {
    const on = () => setView({ bearing: map.getBearing(), pitch: map.getPitch() });
    map.on('rotate', on);
    map.on('pitch', on);
    return () => { map.off('rotate', on); map.off('pitch', on); };
  }, []);
  const tilted = Math.abs(view.bearing) > 1 || (!hasTerrain && view.pitch > 1);
  const everyone = () => {
    update({ selected: null, following: false });
    const pts: [number, number][] = [];
    for (const id of s.riders.keys()) {
      const p = riderPosition(id);
      const look = lookOf(s.lastSeen.get(id));
      if (p && look !== 'stale') pts.push([p.lon, p.lat]);
    }
    if (pts.length) fitPoints(pts);
    else fitResort();
  };
  return (
    <div class="controls">
      <div class="ctl-group glass">
        <button class="ctl" title="Whole mountain" aria-label="Show the whole mountain" onClick={() => { update({ following: false }); fitResort(); }}><IconMountain /></button>
        <button class="ctl" title="Everyone" aria-label="Show everyone" onClick={everyone}><IconPeople /></button>
      </div>
      {hasTerrain && (
        <div class="ctl-group glass">
          <button class="ctl ctl-text" aria-label="Switch between 3D and flat"
            onClick={() => map.easeTo({ pitch: view.pitch > 5 ? 0 : 55, duration: 600, freezeElevation: true })}>{view.pitch > 5 ? '2D' : '3D'}</button>
        </div>
      )}
      {tilted && (
        <div class="ctl-group glass">
          <button class="ctl" aria-label="Face north" onClick={() => map.easeTo({ bearing: 0, pitch: hasTerrain ? view.pitch : 0, duration: 500, freezeElevation: true })}>
            <IconCompass bearing={view.bearing} />
          </button>
        </div>
      )}
    </div>
  );
}

function RiderStrip() {
  const s = useStore();
  const riders = sortedRiders();
  if (!riders.length) {
    if (s.phase !== 'ready') return null;
    return <div class="strip glass strip-empty">Nobody has joined yet</div>;
  }
  const select = (r: Rider) => {
    const p = riderPosition(r.id);
    update({ selected: r.id, following: false });
    if (p) focusOn(p.lon, p.lat, 14.5);
  };
  return (
    <nav class="strip glass" aria-label="Riders">
      {riders.map((r) => {
        const ls = s.lastSeen.get(r.id);
        const look = lookOf(ls);
        return (
          <button key={r.id} class={`chip is-${look}${s.selected === r.id ? ' is-selected' : ''}`} onClick={() => select(r)}>
            <Avatar r={r} size={32} />
            <span class="chip-text">
              <b>{r.name}</b>
              <small>{look === 'none' ? 'Not out yet' : look === 'riding' ? 'Riding' : look === 'paused' ? 'Break' : look === 'stopped' ? 'Stopped' : fmt.ago(ls!.t)}</small>
            </span>
          </button>
        );
      })}
    </nav>
  );
}

function Metric({ label, value, children }: { label: string; value?: string; children?: preact.ComponentChildren }) {
  return (
    <div class="metric">
      <div class="metric-v">{children ?? value}</div>
      <div class="metric-l">{label}</div>
    </div>
  );
}

function RiderSheet() {
  const s = useStore();
  const id = s.selected;
  const r = id ? s.riders.get(id) : undefined;
  useEffect(() => {
    if (!s.following || !id) return;
    const p = riderPosition(id);
    if (p) focusOn(p.lon, p.lat, undefined, 900);
  });
  if (!r || !id) return null;
  const ls = s.lastSeen.get(id);
  const look = lookOf(ls);
  const st = s.stats.get(id);
  const pos = riderPosition(id);
  const tr = s.tracks.get(id);
  const alt = ls?.fix?.alt ?? (tr && tr.alt.length ? tr.alt[tr.alt.length - 1] : null);
  const moving = look === 'riding';
  return (
    <section class={`sheet glass is-${look}`} aria-label={r.name}>
      <div class="sheet-head">
        <Avatar r={r} size={44} />
        <div class="sheet-title">
          <h2>{r.name}</h2>
          <p class={`status is-${look}`}>{statusLine(ls)}</p>
        </div>
        <button class="icon-btn" aria-label="Close" onClick={() => update({ selected: null, following: false })}><IconClose size={18} /></button>
      </div>
      {ls && (
        <div class="metrics">
          <Metric label="Speed" value={moving ? fmt.speed(ls.fix?.spd ?? null) : '–'} />
          <Metric label="Altitude" value={fmt.height(alt)} />
          <Metric label="Battery">
            {ls.batt != null ? <span class={`batt${ls.batt <= 20 ? ' low' : ''}`}><IconBattery pct={ls.batt} /> {ls.batt}%</span> : '–'}
          </Metric>
          <Metric label="Updated" value={look === 'stale' ? fmt.clock(ls.t) : fmt.ago(ls.t)} />
        </div>
      )}
      {st && st.run_count > 0 && (
        <p class="today">
          Today: <b>{fmt.height(st.vertical_m)}</b> down · <b>{st.run_count}</b> {st.run_count === 1 ? 'run' : 'runs'} · top <b>{fmt.speed(st.top_speed_mps)}</b>
        </p>
      )}
      {pos && (
        <div class="sheet-actions">
          <button class={`btn${s.following ? ' on' : ''}`} onClick={() => update({ following: !s.following })}>
            <IconFollow size={18} /> {s.following ? 'Following' : 'Follow'}
          </button>
          <button class="btn" onClick={() => { update({ following: false }); focusOn(pos.lon, pos.lat, 15.5); }}>
            Zoom in
          </button>
        </div>
      )}
    </section>
  );
}

function Notice() {
  const s = useStore();
  if (s.phase === 'no-trip') {
    return <div class="notice glass"><h2>No trip yet</h2><p>The map fills in as soon as a trip starts.</p></div>;
  }
  if (s.phase === 'error') {
    return <div class="notice glass"><h2>Can't reach the map</h2><p>Check the connection. It will keep trying.</p></div>;
  }
  return null;
}

export function App() {
  useEffect(() => {
    // Tapping empty map closes the rider card; dragging stops following.
    const click = () => state.selected && update({ selected: null, following: false });
    const drag = () => state.following && update({ following: false });
    map.on('click', click);
    map.on('dragstart', drag);
    return () => { map.off('click', click); map.off('dragstart', drag); };
  }, []);
  return (
    <>
      <TopBar />
      <Controls />
      <Notice />
      <div class="bottom">
        <RiderSheet />
        <RiderStrip />
      </div>
    </>
  );
}
