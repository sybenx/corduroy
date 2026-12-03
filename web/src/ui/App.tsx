import { useEffect, useState } from 'preact/hooks';
import { fitPoints, fitResort, hasTerrain, map, set3d, terrainAvailable } from '../map/map';
import { setLook } from '../map/snow';
import { riderNow } from '../replay';
import { state, update } from '../store';
import { Chat, unreadCount } from './Chat';
import { useEscape, useStore } from './common';
import { IconChat, IconCompass, IconMountain, IconPeople } from './icons';
import { Join } from './Join';
import { YouSheet } from './YouSheet';
import { GroupSheet } from './GroupSheet';
import { StatusChip, StatusSheet, statusUrl } from './StatusSheet';
import { openStatusPage } from '../live';
import { MediaViewer } from './MediaViewer';
import { RiderSheet } from './RiderSheet';
import { BottomCard, RidingNow, SaveOffer } from './Timeline';
import { DayPicker, TopBar } from './TopBar';

/** The mountain button's chooser: Snow or Satellite, 3D, and the whole mountain. */
function MapMenu({ close }: { close: () => void }) {
  const s = useStore();
  useEscape(close, true);
  const hasImagery = !!s.pkg?.files.imagery;
  const pick = (look: 'snow' | 'satellite') => setLook(map, s.pkg, look);
  return (
    <>
      <div class="scrim clear" onClick={close} />
      <div class="map-menu glass" role="dialog" aria-label="Map">
        <div class="looks" role="radiogroup" aria-label="Map look">
          <button role="radio" aria-checked={s.lookShown === 'snow'} class={`look look-snow${s.lookShown === 'snow' ? ' on' : ''}`} onClick={() => pick('snow')}>
            <i aria-hidden="true" /><span>Snow</span>
          </button>
          <button role="radio" aria-checked={s.lookShown === 'satellite'} disabled={!hasImagery} class={`look look-sat${s.lookShown === 'satellite' ? ' on' : ''}`} onClick={() => pick('satellite')}>
            <i aria-hidden="true" /><span>Satellite</span>
          </button>
        </div>
        {!hasImagery && <p class="hint pad">This map has no satellite photos.</p>}
        {terrainAvailable && (
          <label class="toggle menu-row">
            <span>3D</span>
            <input type="checkbox" role="switch" checked={s.want3d} onChange={(e) => set3d((e.currentTarget as HTMLInputElement).checked)} />
            <i aria-hidden="true" />
          </label>
        )}
        {s.pkg && statusUrl() && (
          <button class="menu-row whole" onClick={() => { close(); openStatusPage(s.pkg!.resort.id, statusUrl()); }}>Runs and lifts</button>
        )}
        <button class="menu-row whole" onClick={() => { close(); update({ following: false }); fitResort(); }}>Show the whole mountain</button>
      </div>
    </>
  );
}

function Controls() {
  const s = useStore();
  const [view, setView] = useState({ bearing: 0, pitch: 0 });
  const [mapMenu, setMapMenu] = useState(false);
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
      const n = riderNow(id);
      if (n.pos && n.look !== 'stale') pts.push([n.pos.lon, n.pos.lat]);
    }
    if (pts.length) fitPoints(pts);
    else fitResort();
  };
  const unread = unreadCount();
  return (
    <div class="controls">
      <div class="ctl-group glass">
        <button class={`ctl${mapMenu ? ' on' : ''}`} title="Map" aria-label="Map: Snow or Satellite, 3D, whole mountain" aria-expanded={mapMenu}
          onClick={() => setMapMenu(!mapMenu)}><IconMountain /></button>
        <button class="ctl" title="Everyone" aria-label="Show everyone" onClick={everyone}><IconPeople /></button>
      </div>
      <div class="ctl-group glass">
        <button class={`ctl${s.panel === 'chat' ? ' on' : ''}`} title="Chat" aria-label={unread ? `Chat, ${unread} new` : 'Chat'} onClick={() => update({ panel: s.panel === 'chat' ? null : 'chat' })}>
          <IconChat />
          {unread > 0 && s.panel !== 'chat' && <span class="badge">{unread > 9 ? '9+' : unread}</span>}
        </button>
      </div>
      {mapMenu && <MapMenu close={() => setMapMenu(false)} />}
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

function Notice() {
  const s = useStore();
  if (s.phase === 'error') {
    return <div class="notice glass"><h2>Can't reach the map</h2><p>Check the connection. It will keep trying.</p></div>;
  }
  return null;
}

function Toast() {
  const s = useStore();
  return s.toast ? <div class="toast" role="status">{s.toast}</div> : null;
}

export function App() {
  const s = useStore();
  useEffect(() => {
    // Tapping empty map closes the rider card; dragging stops following.
    const click = () => (state.selected || state.panel === 'days') && update({ selected: null, following: false, panel: state.panel === 'days' ? null : state.panel });
    const drag = () => state.following && update({ following: false });
    map.on('click', click);
    map.on('dragstart', drag);
    if (new URLSearchParams(location.search).has('chat')) update({ panel: 'chat' });
    return () => { map.off('click', click); map.off('dragstart', drag); };
  }, []);
  return (
    <>
      <TopBar />
      <div class="top-stack">
        <RidingNow />
        <SaveOffer />
        <StatusChip />
      </div>
      <Controls />
      <Notice />
      <div class={`bottom${s.panel === 'chat' ? ' has-chat' : ''}`}>
        <RiderSheet />
        <BottomCard />
      </div>
      <DayPicker />
      <Chat />
      <Join />
      <YouSheet />
      <GroupSheet />
      <StatusSheet />
      <MediaViewer />
      <Toast />
    </>
  );
}
