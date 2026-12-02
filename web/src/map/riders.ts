// Rider dots: plain DOM markers, so avatars, names and battery stay crisp.
import maplibregl from 'maplibre-gl';
import type { Rider } from '../api';
import { state, update } from '../store';
import { fmt, initials, lookOf, onColor } from '../ui/format';
import { map } from './map';

interface Entry {
  marker: maplibregl.Marker;
  /** our inner element; the outer one belongs to MapLibre */
  el: HTMLDivElement;
  key: string;
}
const entries = new Map<string, Entry>();

/** Where to draw a rider: the newest of their last ping and their track. */
export function riderPosition(id: string): { lon: number; lat: number; t: number } | null {
  const ls = state.lastSeen.get(id);
  const tr = state.tracks.get(id);
  let best: { lon: number; lat: number; t: number } | null = ls?.fix ? { lon: ls.fix.lon, lat: ls.fix.lat, t: ls.fix.t } : null;
  if (tr && tr.t.length) {
    const i = tr.t.length - 1;
    if (!best || tr.t[i] > best.t) best = { lon: tr.lon[i], lat: tr.lat[i], t: tr.t[i] };
  }
  return best;
}

function avatarHtml(r: Rider): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
  return r.avatar_url
    ? `<img src="${esc(r.avatar_url)}" alt="" draggable="false">`
    : `<span style="color:${onColor(r.color)}">${esc(initials(r))}</span>`;
}

function build(r: Rider): { outer: HTMLDivElement; el: HTMLDivElement } {
  const outer = document.createElement('div');
  const el = document.createElement('div');
  outer.appendChild(el);
  el.className = 'rdot';
  el.innerHTML = `<div class="rdot-pulse"></div><div class="rdot-av"></div><div class="rdot-badge"></div><div class="rdot-label"><b></b><i></i></div>`;
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    update({ selected: state.selected === r.id ? null : r.id, following: false });
  });
  return { outer, el };
}

export function drawRiders() {
  if (!map) return;
  const seen = new Set<string>();
  for (const [id, r] of state.riders) {
    const pos = riderPosition(id);
    if (!pos) continue;
    seen.add(id);
    let e = entries.get(id);
    if (!e) {
      const { outer, el } = build(r);
      const marker = new maplibregl.Marker({ element: outer, anchor: 'center' }).setLngLat([pos.lon, pos.lat]).addTo(map);
      e = { marker, el, key: '' };
      entries.set(id, e);
    }
    e.marker.setLngLat([pos.lon, pos.lat]);
    const ls = state.lastSeen.get(id);
    const look = lookOf(ls);
    const low = ls?.batt != null && ls.batt <= 20;
    const sub = look === 'stale' ? fmt.ago(ls!.t) : ls?.batt != null ? `${ls.batt}%` : '';
    const selected = state.selected === id;
    const dim = !!state.selected && !selected;
    const key = [r.name, r.color, r.avatar_url, look, sub, low, selected, dim].join('|');
    if (key === e.key) continue;
    e.key = key;
    const el = e.el;
    el.className = `rdot is-${look}${selected ? ' is-selected' : ''}${dim ? ' is-dim' : ''}${low ? ' is-low' : ''}`;
    el.style.setProperty('--c', r.color);
    e.marker.getElement().style.zIndex = selected ? '20' : look === 'riding' ? '10' : look === 'stale' ? '1' : '5';
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', `${r.name}`);
    const av = el.querySelector('.rdot-av') as HTMLDivElement;
    const avKey = `${r.avatar_url}|${r.name}|${r.color}`;
    if (av.dataset.k !== avKey) { av.innerHTML = avatarHtml(r); av.dataset.k = avKey; }
    (el.querySelector('.rdot-label b') as HTMLElement).textContent = r.name;
    const i = el.querySelector('.rdot-label i') as HTMLElement;
    i.textContent = sub;
    i.style.display = sub ? '' : 'none';
  }
  for (const [id, e] of entries) {
    if (!seen.has(id) || !state.riders.has(id)) { e.marker.remove(); entries.delete(id); }
  }
}
