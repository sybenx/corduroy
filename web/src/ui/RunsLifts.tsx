// Runs and lifts (RunsLifts): the resort's run and lift status as last
// shared, lifts or runs, from the map menu or a run's card.
import { useState } from 'preact/hooks';
import { openStatusPage } from '../live';
import { DIFFICULTY_COLOR } from '../map/style';
import { state, update } from '../store';
import { useEscape, useStore } from './common';
import { fmt } from './format';
import { IconClose, IconLift } from './icons';

// The status page's difficulty words to the map's trail marks.
const DIFF: Record<string, { color: string; shape: 'dot' | 'sq' | 'dia'; double?: boolean }> = {
  green: { color: DIFFICULTY_COLOR.easy, shape: 'dot' },
  blue: { color: DIFFICULTY_COLOR.intermediate, shape: 'sq' },
  black: { color: DIFFICULTY_COLOR.advanced, shape: 'dia' },
  double_black: { color: DIFFICULTY_COLOR.expert, shape: 'dia', double: true },
  extreme: { color: DIFFICULTY_COLOR.extreme, shape: 'dia', double: true },
  park: { color: DIFFICULTY_COLOR.freeride, shape: 'sq' },
};

/** "12:30" from the status page's HH:MM, in the viewer's clock style. */
function hhmm(v: string | undefined): string | null {
  const m = v && /^(\d{2}):(\d{2})$/.exec(v);
  if (!m) return null;
  const d = new Date(2000, 0, 1, Number(m[1]), Number(m[2]));
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s?[AaPp]\.?[Mm]\.?$/, '');
}

/** The word on a lift's pill: Open, On hold, Opens 10:30, Closed. */
export function liftWord(status: string | null | undefined, opens?: string): { text: string; cls: string } {
  switch (status) {
    case 'open': return { text: 'Open', cls: 'st-open' };
    case 'hold': return { text: 'On hold', cls: 'st-hold' };
    case 'scheduled': { const t = hhmm(opens); return { text: t ? `Opens ${t}` : 'Opens later', cls: 'st-scheduled' }; }
    case 'closed': return { text: 'Closed', cls: 'st-closed' };
    default: return { text: 'Not known', cls: '' };
  }
}

export function statusUrl(): string | null {
  const id = state.pkg?.resort.id;
  return state.pkg?.resort.status_url ?? state.resorts.find((r) => r.id === id)?.status_url ?? state.trip?.resort.status_url ?? null;
}

export function RunsLifts() {
  const s = useStore();
  const [tab, setTab] = useState<'lifts' | 'runs'>('lifts');
  const open = s.panel === 'status';
  const close = () => update({ panel: null });
  useEscape(close, open);
  if (!open) return null;
  const st = s.resortStatus && s.resortStatus.resort_id === s.pkg?.resort.id ? s.resortStatus : null;
  const url = statusUrl();
  const resort = s.pkg?.resort.name ?? '';
  const by = st?.shared_by ? s.riders.get(st.shared_by)?.name : null;
  const head = (
    <header class="dialog-head">
      <div class="grow-col">
        <h2>Runs and lifts</h2>
        {st && <small>{resort} · updated {fmt.ago(st.source_time)}{by ? ` by ${by}` : ''}</small>}
      </div>
      <button class="icon-btn" aria-label="Close" onClick={close}><IconClose size={18} /></button>
    </header>
  );
  if (!st) {
    return (
      <>
        <div class="scrim" onClick={close} />
        <section class="dialog glass runs-lifts" role="dialog" aria-label="Runs and lifts">
          {head}
          <div class="dialog-body">
            <p>Nobody has shared what's open at {resort || 'this resort'} today.</p>
            {url && s.pkg && <button class="btn primary wide" onClick={() => openStatusPage(s.pkg!.resort.id, url)}>Open the resort's page</button>}
          </div>
        </section>
      </>
    );
  }
  const runsOpen = st.runs.filter((r) => r.open).length;
  const liftsOpen = st.lifts.filter((l) => l.status === 'open').length;
  const lifts = [...st.lifts].sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open') || a.name.localeCompare(b.name));
  const areas = new Map<string, typeof st.runs>();
  for (const r of st.runs) {
    const a = r.area || 'Other runs';
    (areas.get(a) ?? areas.set(a, []).get(a)!).push(r);
  }
  const areaList = [...areas.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  return (
    <>
      <div class="scrim" onClick={close} />
      <section class="dialog glass runs-lifts" role="dialog" aria-label="Runs and lifts">
        {head}
        <div class="dialog-body">
          <p class="status-sum"><b>{runsOpen} of {st.runs.length} runs</b> and <b>{liftsOpen} of {st.lifts.length} lifts</b> open</p>
          <div class="seg-toggle" role="tablist">
            <button role="tab" aria-selected={tab === 'lifts'} class={tab === 'lifts' ? 'on' : ''} onClick={() => setTab('lifts')}>Lifts</button>
            <button role="tab" aria-selected={tab === 'runs'} class={tab === 'runs' ? 'on' : ''} onClick={() => setTab('runs')}>Runs</button>
          </div>
          {tab === 'lifts' ? (
            <ul class="list status-list">
              {lifts.map((l) => {
                const w = liftWord(l.status, l.opens);
                return (
                  <li key={'l' + l.name} class={l.status === 'closed' ? 'is-closed' : ''}>
                    <span class="diff-slot lift-ico"><IconLift size={18} /></span>
                    <div class="list-main"><b>{l.name}</b></div>
                    <span class={`st ${w.cls}`}>{w.text}</span>
                  </li>
                );
              })}
            </ul>
          ) : areaList.map(([area, runs]) => (
            <div class="field" key={area}>
              {areaList.length > 1 && <span class="label">{area}</span>}
              <ul class="list status-list">
                {[...runs].sort((a, b) => Number(b.open) - Number(a.open) || a.name.localeCompare(b.name)).map((r) => {
                  const d = r.difficulty ? DIFF[r.difficulty] : undefined;
                  return (
                    <li key={'r' + r.name} class={r.open ? '' : 'is-closed'}>
                      <span class="diff-slot"><i class={`diff diff-${d?.shape ?? 'dot'}${d?.double ? ' double' : ''}`} style={{ '--c': d?.color ?? '#8a929e' } as never} /></span>
                      <div class="list-main"><b>{r.name}</b>{r.groomed && r.open && <small class="groomed">Groomed</small>}</div>
                      <span class={`st ${r.open ? 'st-open' : 'st-closed'}`}>{r.open ? 'Open' : 'Closed'}</span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          {url && s.pkg && <button class="btn wide" onClick={() => openStatusPage(s.pkg!.resort.id, url)}>Open the resort's page</button>}
        </div>
      </section>
    </>
  );
}
