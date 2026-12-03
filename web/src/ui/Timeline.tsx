// The bottom card: time, the day's slider with chat and photo marks, LIVE,
// and the riders. The slider only moves when dragged; the right-hand end of
// today is live.
import { useRef, useState } from 'preact/hooks';
import type { Rider } from '../api';
import { goLive, lookAtResort } from '../live';
import { cachePackage, canSaveOffline, packageBytes, pkgKey, sizeLabel } from '../offline';
import { IconDownload } from './icons';
import { focusOn } from '../map/map';
import { dayRange, riderNow, ridingNowCount, type Look } from '../replay';
import { isLive, state, update, viewT } from '../store';
import { dayName } from '../time';
import { Avatar, useStore } from './common';
import { fmt } from './format';

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));

function Slider({ lo, hi, live }: { lo: number; hi: number; live: boolean }) {
  const s = state;
  const ref = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState(false);
  const T = live ? hi : clamp(viewT(), lo, hi);
  const frac = hi > lo ? (T - lo) / (hi - lo) : 1;
  const today = s.date === s.today;

  const setT = (t: number) => {
    if (today && t >= hi - (hi - lo) * 0.004) update({ viewTime: null, following: false });
    else update({ viewTime: Math.round(clamp(t, lo, hi)), following: false });
  };
  const fromX = (x: number) => {
    const r = ref.current!.getBoundingClientRect();
    setT(lo + clamp((x - r.left) / r.width, 0, 1) * (hi - lo));
  };
  const onKey = (e: KeyboardEvent) => {
    const step = (e.shiftKey ? 10 : 1) * 60_000;
    if (e.key === 'ArrowLeft') setT(T - step);
    else if (e.key === 'ArrowRight') setT(T + step);
    else if (e.key === 'Home') setT(lo);
    else if (e.key === 'End') setT(hi);
    else return;
    e.preventDefault();
  };

  const marks: { left: number; kind: 'msg' | 'media'; color: string; key: string }[] = [];
  for (const m of s.messages.values()) {
    if (m.t < lo || m.t > hi) continue;
    marks.push({ left: (m.t - lo) / (hi - lo), kind: 'msg', color: s.riders.get(m.rider_id)?.color ?? '#687080', key: 'm' + m.id });
  }
  for (const m of s.media.values()) {
    if (m.taken_at < lo || m.taken_at > hi) continue;
    marks.push({ left: (m.taken_at - lo) / (hi - lo), kind: 'media', color: s.riders.get(m.rider_id)?.color ?? '#687080', key: 'p' + m.id });
  }

  return (
    <div
      class={`slider${drag ? ' is-drag' : ''}${live ? ' is-live' : ''}`}
      ref={ref}
      role="slider"
      tabIndex={0}
      aria-label="Time of day"
      aria-valuemin={lo}
      aria-valuemax={hi}
      aria-valuenow={T}
      aria-valuetext={live ? 'Now' : fmt.clock(T)}
      onKeyDown={onKey}
      onPointerDown={(e) => { try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* synthetic or lost pointer */ } setDrag(true); fromX(e.clientX); }}
      onPointerMove={(e) => { if (drag) fromX(e.clientX); }}
      onPointerUp={() => setDrag(false)}
      onPointerCancel={() => setDrag(false)}
    >
      <div class="slider-marks" aria-hidden="true">
        {marks.map((m) => <i key={m.key} class={`mark mark-${m.kind}`} style={{ left: `${m.left * 100}%`, '--c': m.color } as never} />)}
      </div>
      <div class="slider-track"><div class="slider-fill" style={{ width: `${frac * 100}%` }} /></div>
      <div class="slider-thumb" style={{ left: `${frac * 100}%` }}>
        {drag && <span class="slider-bubble">{live ? 'Now' : fmt.clock(T)}</span>}
      </div>
    </div>
  );
}

const ORDER: Record<Look, number> = { riding: 0, paused: 1, stopped: 2, stale: 3, none: 4 };

function RiderStrip() {
  const s = state;
  const live = isLive() && s.date === s.today;
  const riders = [...s.riders.values()]
    .map((r) => ({ r, now: riderNow(r.id) }))
    .sort((a, b) => ORDER[a.now.look] - ORDER[b.now.look] || a.r.name.localeCompare(b.r.name));
  if (!riders.length) return s.phase === 'ready' ? <div class="strip strip-empty">Nobody has joined yet</div> : null;
  const select = (r: Rider) => {
    // Your own chip opens your settings.
    if (s.me && r.id === s.me.rider.id) { update({ panel: 'you' }); return; }
    const p = riderNow(r.id).pos;
    update({ selected: r.id, following: false });
    if (p) focusOn(p.lon, p.lat, 14.5);
  };
  const label = (look: Look) => {
    if (look === 'none') return live ? 'Not out yet' : 'Not out';
    if (look === 'riding') return 'Riding';
    if (look === 'paused') return 'Break';
    if (look === 'stopped') return 'Stopped';
    return 'Not moving';
  };
  return (
    <nav class="strip" aria-label="Riders">
      {riders.map(({ r, now }) => (
        <button key={r.id} class={`chip is-${now.look}${s.selected === r.id ? ' is-selected' : ''}`} style={{ '--c': r.color } as never} onClick={() => select(r)}>
          <Avatar r={r} size={32} look={now.look} />
          <span class="chip-text">
            <b>{r.name}</b>
            <small>{now.look === 'stale' && live && now.ls ? fmt.ago(now.ls.t) : label(now.look)}</small>
          </span>
        </button>
      ))}
    </nav>
  );
}

function SaveMapButton() {
  const s = state;
  const pkg = s.pkg && s.pkg.resort.id === s.lookResort ? s.pkg : null;
  if (!pkg || !canSaveOffline()) return null;
  const saved = s.savedPackages.has(pkgKey(pkg));
  const saving = s.saving === pkgKey(pkg);
  return (
    <button class={`btn wide save-offline${saved ? ' done' : ''}`} disabled={saved || saving} onClick={() => void cachePackage(pkg, { announce: true })}>
      <IconDownload size={18} /> {saved ? 'Map saved for no signal' : saving ? 'Saving map' : `Save map for no signal (${sizeLabel(packageBytes(pkg))})`}
    </button>
  );
}

/** Looking at another resort while trips exist: its map, saving it, and the way back. */
function LookCard() {
  const s = state;
  const r = s.resorts.find((x) => x.id === s.lookResort);
  const cur = s.trips.find((t) => t.status === 'current');
  const back = cur ?? s.trips[0];
  return (
    <section class="card glass empty" aria-label="Looking around">
      <div class="empty-body">
        <p class="empty-text"><b>{r?.name ?? 'Looking around'}.</b> Just looking around. Riding here starts a trip on its own.</p>
        <SaveMapButton />
        {back && (
          <button class={`btn wide${cur ? ' primary' : ''}`} onClick={goLive}>
            {cur ? 'Go live' : `Back to ${back.resort.name}`}
          </button>
        )}
      </div>
    </section>
  );
}

/** No trips yet: a calm word, a resort to look around, and saving it for no signal. */
function EmptyCard() {
  const s = state;
  return (
    <section class="card glass empty" aria-label="Nothing yet">
      <div class="empty-body">
        <p class="empty-text"><b>Nothing yet.</b> Tap START on your phone at the resort and it shows up here.</p>
        {s.resorts.length > 1 && (
          <div class="resort-chips" role="radiogroup" aria-label="Look around a resort">
            {s.resorts.map((r) => (
              <button key={r.id} role="radio" aria-checked={r.id === s.lookResort} class={`rchip${r.id === s.lookResort ? ' on' : ''}`} onClick={() => void lookAtResort(r.id)}>
                {r.name}
              </button>
            ))}
          </div>
        )}
        <SaveMapButton />
      </div>
    </section>
  );
}

export function BottomCard() {
  const s = useStore();
  if (s.phase === 'no-trip') return <EmptyCard />;
  if (s.phase === 'ready' && !s.trip && s.lookResort) return <LookCard />;
  if (s.phase !== 'ready' || !s.date) return <div class="card glass"><RiderStrip /></div>;
  const [lo, hi] = dayRange();
  const today = s.date === s.today;
  const live = isLive() && today;
  const T = live ? hi : viewT();
  return (
    <section class="card glass" aria-label="Timeline">
      <div class="tl">
        <div class="tl-head">
          <div class="tl-time">
            <b>{live ? 'Now' : fmt.clock(T)}</b>
            <small>{s.dayLoading ? 'Loading the day' : dayName(s.date, s.today, 'long')}</small>
          </div>
          <button
            class={`live-btn${live ? '' : ' is-lit'}`}
            onClick={goLive}
            disabled={live || !((s.today && s.days.includes(s.today)) || s.trips.some((t) => t.status === 'current'))}
            aria-label={live ? 'Showing live' : 'Back to live'}
          >
            <i />LIVE
          </button>
        </div>
        <Slider lo={lo} hi={hi} live={live} />
        <div class="tl-ends"><span>{fmt.clock(lo)}</span><span>{today ? 'Now' : fmt.clock(hi)}</span></div>
      </div>
      <RiderStrip />
    </section>
  );
}

/** On mobile data the map isn't saved on its own: offer it, with its size. */
export function SaveOffer() {
  const s = useStore();
  const pkg = s.pkg;
  if (!pkg || !s.offerSave || s.offerSave !== pkgKey(pkg) || s.savedPackages.has(pkgKey(pkg)) || s.phase !== 'ready') return null;
  const saving = s.saving === pkgKey(pkg);
  return (
    <button class="banner glass save-pill" disabled={saving} onClick={() => void cachePackage(pkg, { announce: true })}>
      <IconDownload size={16} />
      <span>{saving ? 'Saving map' : `Save map for no signal (${sizeLabel(packageBytes(pkg))})`}</span>
    </button>
  );
}

/** While looking back: how many are out riding right now. */
export function RidingNow() {
  const s = useStore();
  const live = isLive() && s.date === s.today;
  const rodeToday = (s.today && s.days.includes(s.today)) || s.trips.some((t) => t.status === 'current');
  if (live || s.phase !== 'ready' || !rodeToday) return null;
  const n = ridingNowCount();
  return (
    <button class="banner glass riding-now" onClick={goLive}>
      <i class={n ? 'on' : ''} />
      <span>{n === 0 ? 'Nobody riding right now' : n === 1 ? '1 riding right now' : `${n} riding right now`}</span>
      <b>Go live</b>
    </button>
  );
}
