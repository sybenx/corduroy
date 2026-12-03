// The camera following one rider or a group (a merged bubble tapped on the
// map, a rider card's Follow, or Follow me). Dragging the map stops it.
import maplibregl from 'maplibre-gl';
import { riderNow } from '../replay';
import { state, update } from '../store';
import { focusOn, map, uiPadding } from './map';

/** Follow these riders: the map keeps them in view as they move. */
export function follow(ids: string[]) {
  update({ followIds: ids, following: true, selected: ids.length === 1 ? state.selected : null, panel: state.panel === 'trail' ? null : state.panel, trail: null });
  last = '';
  applyFollow(true);
}

export function stopFollowing() {
  update({ following: false, followIds: [] });
}

let last = '';

/** Keep the followed riders in view. Called on every change; moves only when they moved. */
export function applyFollow(first = false) {
  if (!map || !state.following || !state.followIds.length) return;
  const pts: [number, number][] = [];
  for (const id of state.followIds) {
    const p = riderNow(id).pos;
    if (p) pts.push([p.lon, p.lat]);
  }
  if (!pts.length) return;
  const key = pts.map((p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`).join(';');
  if (key === last && !first) return;
  last = key;
  if (pts.length === 1) {
    focusOn(pts[0][0], pts[0][1], first ? 14.5 : undefined, first ? 800 : 900);
    return;
  }
  const b = new maplibregl.LngLatBounds();
  pts.forEach((p) => b.extend(p));
  // Close together: keep the zoom and center them. Spread out: fit them.
  const c = b.getCenter();
  const sw = map.project(b.getSouthWest()), ne = map.project(b.getNorthEast());
  const pad = uiPadding();
  const fits = Math.abs(ne.x - sw.x) < map.getContainer().clientWidth - pad.left - pad.right - 60
    && Math.abs(sw.y - ne.y) < map.getContainer().clientHeight - pad.top - pad.bottom - 60;
  if (fits && !first) focusOn(c.lng, c.lat, undefined, 900);
  else map.fitBounds(b, { padding: pad, maxZoom: 15.5, duration: 900, freezeElevation: true });
}
