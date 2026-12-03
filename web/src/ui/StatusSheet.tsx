// Run and lift status as last shared from the resort's own page: a small
// chip under the header, and a list of lifts and runs (by area).
import { openStatusPage } from '../live';
import { state, update } from '../store';
import { DIFFICULTY_COLOR } from '../map/style';
import { useEscape, useStore } from './common';
import { fmt } from './format';
import { IconClose } from './icons';

const LIFT_WORD: Record<string, string> = { open: 'Open', closed: 'Closed', hold: 'On hold', scheduled: 'Opens later', unknown: 'Not known' };

// The status page's difficulty words to the map's trail colors.
const DIFF: Record<string, { color: string; shape: 'dot' | 'sq' | 'dia'; double?: boolean }> = {
  green: { color: DIFFICULTY_COLOR.easy, shape: 'dot' },
  blue: { color: DIFFICULTY_COLOR.intermediate, shape: 'sq' },
  black: { color: DIFFICULTY_COLOR.advanced, shape: 'dia' },
  double_black: { color: DIFFICULTY_COLOR.expert, shape: 'dia', double: true },
  park: { color: DIFFICULTY_COLOR.freeride, shape: 'sq' },
};

export function statusUrl(): string | null {
  const id = state.pkg?.resort.id;
  return state.pkg?.resort.status_url ?? state.resorts.find((r) => r.id === id)?.status_url ?? state.trip?.resort.status_url ?? null;
}

/** "Run status from 8:12 AM" under the header, when the shown resort has one. */
export function StatusChip() {
  const s = useStore();
  const st = s.resortStatus;
  if (!st || st.resort_id !== s.pkg?.resort.id) return null;
  const sameDay = new Date(st.source_time).toDateString() === new Date().toDateString();
  return (
    <button class="banner glass status-chip" onClick={() => update({ panel: 'status' })}>
      <span>Run status from {sameDay ? fmt.clock(st.source_time) : new Date(st.source_time).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>
    </button>
  );
}

export function StatusSheet() {
  const s = useStore();
  const open = s.panel === 'status' && !!s.resortStatus;
  useEscape(() => update({ panel: null }), open);
  if (!open || !s.resortStatus) return null;
  const st = s.resortStatus;
  const url = statusUrl();
  const by = st.shared_by ? s.riders.get(st.shared_by)?.name : null;
  const liftsOpen = st.lifts.filter((l) => l.status === 'open').length;
  const runsOpen = st.runs.filter((r) => r.open).length;
  const areas = new Map<string, typeof st.runs>();
  for (const r of st.runs) {
    const a = r.area || 'Other runs';
    (areas.get(a) ?? areas.set(a, []).get(a)!).push(r);
  }
  const areaList = [...areas.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const lifts = [...st.lifts].sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open') || a.name.localeCompare(b.name));
  return (
    <>
      <div class="scrim" onClick={() => update({ panel: null })} />
      <section class="dialog glass status-sheet" role="dialog" aria-label="Runs and lifts">
        <header class="dialog-head">
          <h2>Runs and lifts</h2>
          <button class="icon-btn" aria-label="Close" onClick={() => update({ panel: null })}><IconClose size={18} /></button>
        </header>
        <div class="dialog-body">
          <p class="status-sum">
            <b>{liftsOpen} of {st.lifts.length}</b> lifts and <b>{runsOpen} of {st.runs.length}</b> runs open.
            <small> From {fmt.clock(st.source_time)}{by ? `, shared by ${by}` : ''}.</small>
          </p>
          {url && <button class="btn wide" onClick={() => openStatusPage(st.resort_id, url)}>Open the resort's page</button>}
          <div class="field">
            <span>Lifts</span>
            <ul class="list status-list">
              {lifts.map((l) => (
                <li key={'l' + l.name}>
                  <div class="list-main"><b>{l.name}</b>{l.area && <small>{l.area}</small>}</div>
                  <span class={`st st-${l.status}`}>{LIFT_WORD[l.status] ?? l.status}</span>
                </li>
              ))}
            </ul>
          </div>
          {areaList.map(([area, runs]) => (
            <div class="field" key={area}>
              <span>{area}</span>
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
        </div>
      </section>
    </>
  );
}
