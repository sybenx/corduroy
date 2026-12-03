// Rider dots: plain DOM markers, so avatars, names, battery and chat bubbles
// stay crisp. Live they sit at the last ping; in replay, on the track.
import maplibregl from 'maplibre-gl';
import type { Rider } from '../api';
import { riderNow } from '../replay';
import { avatarOf, isLive, state, update, viewT } from '../store';
import { fmt, initials, onColor } from '../ui/format';
import { map } from './map';

interface Entry {
  marker: maplibregl.Marker;
  /** our inner element; the outer one belongs to MapLibre */
  el: HTMLDivElement;
  key: string;
}
const entries = new Map<string, Entry>();

/** Where a rider is drawn right now, for camera moves. */
export function riderPosition(id: string): { lon: number; lat: number } | null {
  return riderNow(id).pos;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

function avatarHtml(r: Rider): string {
  const src = avatarOf(r);
  return src
    ? `<img src="${esc(src)}" alt="" draggable="false">`
    : `<span style="color:${onColor(r.color)}">${esc(initials(r))}</span>`;
}

function build(r: Rider): { outer: HTMLDivElement; el: HTMLDivElement } {
  const outer = document.createElement('div');
  const el = document.createElement('div');
  outer.appendChild(el);
  el.className = 'rdot';
  el.innerHTML = `<div class="rdot-say"></div><div class="rdot-pulse"></div><div class="rdot-av"></div><div class="rdot-badge"></div><div class="rdot-label"><b></b><i></i></div>`;
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    update({ selected: state.selected === r.id ? null : r.id, following: false });
  });
  return { outer, el };
}

const SAY_MS = 3 * 60_000;

/** The rider's latest chat line within a few minutes before the map's time. */
function recentLine(id: string, T: number): string | null {
  let best: { t: number; text: string } | null = null;
  for (const m of state.messages.values()) {
    if (m.rider_id !== id || m.t > T || T - m.t > SAY_MS) continue;
    if (!best || m.t > best.t) best = m;
  }
  return best ? best.text : null;
}

export function drawRiders() {
  if (!map) return;
  const seen = new Set<string>();
  const live = isLive() && state.date === state.today;
  const T = viewT();
  for (const [id, r] of state.riders) {
    const now = riderNow(id);
    if (!now.pos) continue;
    seen.add(id);
    let e = entries.get(id);
    if (!e) {
      const { outer, el } = build(r);
      const marker = new maplibregl.Marker({ element: outer, anchor: 'center' }).setLngLat([now.pos.lon, now.pos.lat]).addTo(map);
      e = { marker, el, key: '' };
      entries.set(id, e);
    }
    e.marker.setLngLat([now.pos.lon, now.pos.lat]);
    const look = now.look;
    const ls = now.ls;
    const low = live && ls?.batt != null && ls.batt <= 20;
    let sub = '';
    if (live) sub = look === 'stale' && ls ? fmt.ago(ls.t) : ls?.batt != null ? `${ls.batt}%` : '';
    else if (look === 'stale' && now.t) sub = `at ${fmt.clock(now.t)}`;
    const say = recentLine(id, T);
    const selected = state.selected === id;
    const dim = !!state.selected && !selected;
    const key = [r.name, r.color, avatarOf(r), look, sub, low, selected, dim, say].join('|');
    if (key === e.key) continue;
    e.key = key;
    const el = e.el;
    el.className = `rdot is-${look}${selected ? ' is-selected' : ''}${dim ? ' is-dim' : ''}${low ? ' is-low' : ''}${say ? ' has-say' : ''}`;
    el.style.setProperty('--c', r.color);
    e.marker.getElement().style.zIndex = selected ? '20' : say ? '15' : look === 'riding' ? '10' : look === 'stale' ? '1' : '5';
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', `${r.name}`);
    const av = el.querySelector('.rdot-av') as HTMLDivElement;
    const avKey = `${avatarOf(r)}|${r.name}|${r.color}`;
    if (av.dataset.k !== avKey) { av.innerHTML = avatarHtml(r); av.dataset.k = avKey; }
    (el.querySelector('.rdot-label b') as HTMLElement).textContent = r.name;
    const i = el.querySelector('.rdot-label i') as HTMLElement;
    i.textContent = sub;
    i.style.display = sub ? '' : 'none';
    (el.querySelector('.rdot-say') as HTMLElement).textContent = say ?? '';
  }
  for (const [id, e] of entries) {
    if (!seen.has(id) || !state.riders.has(id)) { e.marker.remove(); entries.delete(id); }
  }
}
