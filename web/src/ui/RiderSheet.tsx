// The card for one rider: where they are, how they're doing, and their day.
import { useEffect, useState } from 'preact/hooks';
import type { Segment } from '../api';
import { focusOn, fitPoints } from '../map/map';
import { riderNow } from '../replay';
import { isLive, state, update } from '../store';
import { DIFFICULTY_COLOR } from '../map/style';
import { Avatar, useStore } from './common';
import { fmt, statusLine } from './format';
import { IconBattery, IconClose, IconFollow, IconLift } from './icons';

function Metric({ label, value, children }: { label: string; value?: string; children?: preact.ComponentChildren }) {
  return (
    <div class="metric">
      <div class="metric-v">{children ?? value}</div>
      <div class="metric-l">{label}</div>
    </div>
  );
}

const DIFF_NAME: Record<string, string> = {
  novice: 'Beginner', easy: 'Easy', intermediate: 'Intermediate', advanced: 'Advanced', expert: 'Expert', freeride: 'Off-piste', extreme: 'Extreme',
};

function DiffMark({ d }: { d: string | null | undefined }) {
  const c = (d && DIFFICULTY_COLOR[d]) || '#8a929e';
  const shape = d === 'intermediate' ? 'sq' : d === 'advanced' || d === 'expert' ? 'dia' : 'dot';
  return <i class={`diff diff-${shape}${d === 'expert' ? ' double' : ''}`} style={{ '--c': c } as never} title={d ? DIFF_NAME[d] ?? d : 'Run'} />;
}

/** Jump the map to one run or lift: replay at its end, framed. */
function showSegment(riderId: string, seg: Segment) {
  const tr = state.tracks.get(riderId);
  update({ viewTime: seg.end, selected: riderId, following: false });
  if (!tr) return;
  const pts: [number, number][] = [];
  for (let i = 0; i < tr.t.length; i++) if (tr.t[i] >= seg.start && tr.t[i] <= seg.end) pts.push([tr.lon[i], tr.lat[i]]);
  fitPoints(pts.filter((_, i) => i % 5 === 0 || i === pts.length - 1));
}

function DayList({ riderId }: { riderId: string }) {
  const [open, setOpen] = useState(false);
  const segs = (state.segments.get(riderId) ?? []).filter((x) => x.type !== 'idle');
  if (!segs.length) return null;
  const shown = open ? segs : segs.slice(-4);
  return (
    <div class="segs">
      <div class="segs-head">
        <h3>Runs and lifts</h3>
        {segs.length > 4 && <button class="link" onClick={() => setOpen(!open)}>{open ? 'Show fewer' : `Show all ${segs.length}`}</button>}
      </div>
      <ol>
        {[...shown].reverse().map((g) => (
          <li key={g.start}>
            <button class="seg" onClick={() => showSegment(riderId, g)}>
              <span class="seg-time">{fmt.clock(g.start)}</span>
              {g.type === 'lift' ? <span class="seg-ico"><IconLift size={16} /></span> : <DiffMark d={g.difficulty} />}
              <span class="seg-name">{g.name ?? (g.type === 'lift' ? 'Lift' : 'Unnamed run')}</span>
              <span class="seg-num">{g.type === 'run' ? `${fmt.height(g.vertical_m)} · ${fmt.speed(g.top_speed_mps)}` : fmt.height(g.vertical_m) + ' up'}</span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function RiderSheet() {
  const s = useStore();
  const id = s.selected;
  const r = id ? s.riders.get(id) : undefined;
  useEffect(() => {
    if (!s.following || !id) return;
    const p = riderNow(id).pos;
    if (p) focusOn(p.lon, p.lat, undefined, 900);
  });
  if (!r || !id) return null;
  const live = isLive() && s.date === s.today;
  const now = riderNow(id);
  const ls = now.ls;
  const st = s.stats.get(id);
  const air = st?.biggest_air_ms;
  return (
    <section class={`sheet glass is-${now.look}`} aria-label={r.name}>
      <div class="sheet-head">
        <Avatar r={r} size={44} look={now.look} />
        <div class="sheet-title">
          <h2>{r.name}</h2>
          <p class={`status is-${now.look}`}>{statusLine(now, live)}</p>
        </div>
        <button class="icon-btn" aria-label="Close" onClick={() => update({ selected: null, following: false })}><IconClose size={18} /></button>
      </div>
        {now.pos && (
          <div class="metrics">
            <Metric label="Speed" value={now.look === 'riding' ? fmt.speed(now.spd) : '–'} />
            <Metric label="Altitude" value={fmt.height(now.alt)} />
            {live ? (
              <Metric label="Battery">
                {ls?.batt != null ? <span class={`batt${ls.batt <= 20 ? ' low' : ''}`}><IconBattery pct={ls.batt} /> {ls.batt}%</span> : '–'}
              </Metric>
            ) : null}
            <Metric label={live ? 'Updated' : 'At'} value={live && ls ? (now.look === 'stale' ? fmt.clock(ls.t) : fmt.ago(ls.t)) : now.t ? fmt.clock(now.t) : '–'} />
          </div>
        )}
      <div class="sheet-body">
        {st && st.run_count > 0 && (
          <>
            <div class="stats">
              <div><b>{fmt.height(st.vertical_m)}</b><small>Down</small></div>
              <div><b>{st.run_count}</b><small>{st.run_count === 1 ? 'Run' : 'Runs'}</small></div>
              <div><b>{fmt.speed(st.top_speed_mps)}</b><small>Top speed</small></div>
              <div><b>{fmt.distance(st.distance_m)}</b><small>Distance</small></div>
              {air != null && <div><b>{(air / 1000).toFixed(1)} s</b><small>Biggest air</small></div>}
            </div>
            {st.named_runs.length > 0 && (
              <p class="named">{st.named_runs.slice(0, 8).map((n) => <span key={n} class="tag">{n}</span>)}{st.named_runs.length > 8 && <span class="tag more">+{st.named_runs.length - 8}</span>}</p>
            )}
          </>
        )}
        <DayList riderId={id} />
      </div>
      {now.pos && (
        <div class="sheet-actions">
          {live && (
            <button class={`btn${s.following ? ' on' : ''}`} onClick={() => update({ following: !s.following })}>
              <IconFollow size={18} /> {s.following ? 'Following' : 'Follow'}
            </button>
          )}
          <button class="btn" onClick={() => { update({ following: false }); focusOn(now.pos!.lon, now.pos!.lat, 15.5); }}>Zoom in</button>
        </div>
      )}
    </section>
  );
}
