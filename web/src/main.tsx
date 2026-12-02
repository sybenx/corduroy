import { render } from 'preact';
import './styles.css';
import { initToken } from './auth';
import { createMap, drawTracks } from './map/map';
import { drawRiders } from './map/riders';
import { state, subscribe } from './store';
import { startLive } from './live';
import { App } from './ui/App';

initToken();
const map = createMap(document.getElementById('map')!);

let lastRev = -1;
let lastSel: string | null = null;
subscribe(() => {
  if (state.tracksRev !== lastRev || state.selected !== lastSel) {
    lastRev = state.tracksRev;
    lastSel = state.selected;
    drawTracks();
  }
  drawRiders();
});
map.on('load', () => { lastRev = -1; drawTracks(); });

render(<App />, document.getElementById('ui')!);

// Tell the map how much room the floating UI takes, for fitting.
const root = document.documentElement;
const measure = () => {
  const top = document.querySelector('.topbar')?.getBoundingClientRect();
  const strip = document.querySelector('.bottom')?.getBoundingClientRect();
  if (top) root.style.setProperty('--ui-top', `${top.bottom}px`);
  if (strip) root.style.setProperty('--ui-bottom', `${Math.max(0, window.innerHeight - strip.top)}px`);
};
const ro = new ResizeObserver(measure);
ro.observe(document.querySelector('.topbar')!);
ro.observe(document.querySelector('.bottom')!);
window.addEventListener('resize', measure);

void startLive();
