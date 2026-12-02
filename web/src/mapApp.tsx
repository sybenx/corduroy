// The live map: everything except the landing page, loaded as one chunk.
import { render } from 'preact';
import { createMap } from './map/map';
import { drawTail, drawTracks, updateTrackTime } from './map/tracks';
import { drawRiders } from './map/riders';
import { drawMedia } from './map/media';
import { state, subscribe } from './store';
import { startLive } from './live';
import { App } from './ui/App';

export function startMap() {
  const map = createMap(document.getElementById('map')!);

  let lastRev = -1;
  let lastTail = -1;
  subscribe(() => {
    if (state.tracksRev !== lastRev) {
      lastRev = state.tracksRev;
      lastTail = state.tailRev;
      drawTracks();
    } else if (state.tailRev !== lastTail) {
      lastTail = state.tailRev;
      drawTail();
    }
    updateTrackTime();
    drawRiders();
    drawMedia();
    measure();
  });
  map.on('load', () => { lastRev = -1; drawTracks(); });

  render(<App />, document.getElementById('ui')!);

  // Tell the map how much room the floating UI takes, for fitting.
  const root = document.documentElement;
  function measure() {
    const top = document.querySelector('.topbar')?.getBoundingClientRect();
    const card = document.querySelector('.bottom')?.getBoundingClientRect();
    if (top) root.style.setProperty('--ui-top', `${top.bottom}px`);
    if (card) root.style.setProperty('--ui-bottom', `${Math.max(0, window.innerHeight - card.top)}px`);
  }
  const ro = new ResizeObserver(measure);
  ro.observe(document.querySelector('.topbar')!);
  ro.observe(document.querySelector('.bottom')!);
  window.addEventListener('resize', measure);
  measure();

  void startLive();
}
