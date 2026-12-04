// The mountain button's menu (MapMenu): how much is open, Hide closed runs,
// Snow, Trail map or Satellite, 3D, the map saved for no signal, the whole mountain.
import { openStatusPage } from '../live';
import { fitResort, map, set3d, terrainAvailable } from '../map/map';
import { setLook } from '../map/snow';
import { setHideClosed } from '../map/status';
import { cachePackage, canSaveOffline, packageBytes, pkgKey, sizeLabel } from '../offline';
import { state, update } from '../store';
import { useEscape, useStore } from './common';
import { IconCheck, IconChevron, IconDownload, IconLift } from './icons';
import { statusUrl } from './RunsLifts';

export function hideClosedRuns(on: boolean) {
  try { localStorage.setItem('corduroy.hideClosed', on ? '1' : '0'); } catch { /* fine */ }
  update({ hideClosed: on });
  setHideClosed(map, on);
}

function Switch({ label, hint, on, set }: { label: string; hint: string; on: boolean; set: (on: boolean) => void }) {
  return (
    <label class="toggle menu-switch">
      <span><span class="t-main">{label}</span><small>{hint}</small></span>
      <input type="checkbox" role="switch" checked={on} onChange={(e) => set((e.currentTarget as HTMLInputElement).checked)} />
      <i aria-hidden="true" />
    </label>
  );
}

export function MapMenu() {
  const s = useStore();
  const open = s.panel === 'menu';
  const close = () => update({ panel: null });
  useEscape(close, open);
  if (!open) return null;
  const pkg = s.pkg;
  const hasImagery = !!pkg?.files.imagery;
  const st = s.resortStatus && s.resortStatus.resort_id === pkg?.resort.id ? s.resortStatus : null;
  const url = statusUrl();
  const saved = !!pkg && s.savedPackages.has(pkgKey(pkg));
  const saving = !!pkg && s.saving === pkgKey(pkg);
  const pick = (look: 'snow' | 'flat' | 'satellite') => setLook(map, s.pkg, look);
  return (
    <>
      <div class="scrim clear" onClick={close} />
      <div class="map-menu glass" role="dialog" aria-label="Map">
        {st ? (
          <button class="menu-open" onClick={() => update({ panel: 'status' })}>
            <span class="menu-open-ico"><IconLift size={19} /></span>
            <span class="menu-open-text">
              <b>{st.runs.filter((r) => r.open).length} of {st.runs.length} runs open</b>
              <small>{st.lifts.filter((l) => l.status === 'open').length} of {st.lifts.length} lifts running</small>
            </span>
            <IconChevron size={18} dir="right" />
          </button>
        ) : pkg && url ? (
          <button class="menu-open quiet" onClick={() => { close(); openStatusPage(pkg.resort.id, url); }}>
            <span class="menu-open-ico"><IconLift size={19} /></span>
            <span class="menu-open-text"><b>Runs and lifts</b><small>See what's open today</small></span>
            <IconChevron size={18} dir="right" />
          </button>
        ) : null}
        {st && (
          <div class="menu-sep">
            <Switch label="Hide closed runs" hint="Only what you can ride today" on={s.hideClosed} set={hideClosedRuns} />
          </div>
        )}
        <div class="looks" role="radiogroup" aria-label="Map look">
          <button role="radio" aria-checked={s.lookShown === 'snow'} class={`look look-snow${s.lookShown === 'snow' ? ' on' : ''}`} onClick={() => pick('snow')}>
            <i aria-hidden="true" /><span>Snow</span>
          </button>
          <button role="radio" aria-checked={s.lookShown === 'flat'} class={`look look-flat${s.lookShown === 'flat' ? ' on' : ''}`} onClick={() => pick('flat')}>
            <i aria-hidden="true" /><span>Trail map</span>
          </button>
          <button role="radio" aria-checked={s.lookShown === 'satellite'} disabled={!hasImagery} class={`look look-sat${s.lookShown === 'satellite' ? ' on' : ''}`} onClick={() => pick('satellite')}>
            <i aria-hidden="true" /><span>Satellite</span>
          </button>
        </div>
        {pkg && !hasImagery && <p class="hint pad">This map has no satellite photos.</p>}
        {terrainAvailable && (
          <div class="menu-sep top">
            <Switch label="3D terrain" hint="Tilt with two fingers" on={s.want3d} set={set3d} />
          </div>
        )}
        {pkg && saved && (
          <div class="menu-note">
            <IconCheck size={18} />
            <span><b>{pkg.resort.name} is saved</b>The map works with no signal. Dots catch up when you're back online.</span>
          </div>
        )}
        {pkg && !saved && canSaveOffline() && (
          <button class="btn wide" disabled={saving} onClick={() => void cachePackage(pkg, { announce: true })}>
            <IconDownload size={18} /> {saving ? 'Saving map' : `Save for no signal (${sizeLabel(packageBytes(pkg))})`}
          </button>
        )}
        <button class="menu-row whole" onClick={() => { close(); update({ following: false, followIds: [] }); fitResort(); }}>Show the whole mountain</button>
      </div>
    </>
  );
}

/** For the rare caller that wants the menu shut from outside. */
export const closeMapMenu = () => state.panel === 'menu' && update({ panel: null });
