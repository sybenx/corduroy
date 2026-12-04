// The camera following one rider or a group (a merged bubble tapped on the
// map, a rider card's Follow, or Follow me). Dragging the map stops it.
import maplibregl from 'maplibre-gl';
import { riderNow } from '../replay';
import { isLive, state, update } from '../store';
import { atResort, fitRotated, focusOn, lookUphillFrom, map, uiPadding, viewerMoved } from './map';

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
    // Follow me, at the resort: look up the slope you're on.
    if (first && state.followIds[0] === state.me?.rider.id && atResort(pts[0][0], pts[0][1])) {
      void lookUphillFrom(pts[0][0], pts[0][1], 14.5);
      return;
    }
    focusOn(pts[0][0], pts[0][1], first ? 14.5 : undefined, first ? 800 : 900);
    return;
  }
  const b = new maplibregl.LngLatBounds();
  pts.forEach((p) => b.extend(p));
  // Close together: keep the zoom and center them (a tapped bubble stays one
  // bubble). Spread out: fit them.
  const c = b.getCenter();
  const sw = map.project(b.getSouthWest()), ne = map.project(b.getNorthEast());
  const pad = uiPadding();
  const fits = Math.abs(ne.x - sw.x) < map.getContainer().clientWidth - pad.left - pad.right - 60
    && Math.abs(sw.y - ne.y) < map.getContainer().clientHeight - pad.top - pad.bottom - 60;
  if (fits) focusOn(c.lng, c.lat, undefined, first ? 800 : 900);
  else fitRotated(pts, map.getBearing(), { maxZoom: 15.5, duration: 900 });
}

/** Where the viewer is: their own dot when they're out riding now, else the
 *  browser's location when this site may already read it (never asks). */
async function viewerPosition(): Promise<{ lon: number; lat: number } | null> {
  const me = state.me?.rider.id;
  if (me && isLive() && state.date === state.today) {
    const n = riderNow(me);
    if (n.pos && (n.look === 'riding' || n.look === 'paused')) return n.pos;
  }
  try {
    if (!navigator.geolocation || !navigator.permissions) return null;
    const p = await navigator.permissions.query({ name: 'geolocation' });
    if (p.state !== 'granted') return null;
    return await new Promise((resolve) => navigator.geolocation.getCurrentPosition(
      (g) => resolve({ lon: g.coords.longitude, lat: g.coords.latitude }),
      () => resolve(null),
      { maximumAge: 120_000, timeout: 5000 },
    ));
  } catch {
    return null;
  }
}

let openedOn: string | null = null;

/** Opening the map at the resort you're at: on you, looking up your slope.
 *  Once per resort shown, and never after the viewer moved the map. */
export async function openOnViewer() {
  const id = state.pkg?.resort.id;
  if (!id || openedOn === id || viewerMoved() || state.following) return;
  const pos = await viewerPosition();
  if (!pos || state.pkg?.resort.id !== id || openedOn === id || viewerMoved() || state.following) return;
  if (!atResort(pos.lon, pos.lat)) return;
  openedOn = id;
  await lookUphillFrom(pos.lon, pos.lat, 15);
}

/** A selected rider hidden behind the cards (their card just opened, say) slides into view. */
export function keepSelectedInView() {
  const id = state.selected;
  if (!id || !map || state.following) return;
  const p = riderNow(id).pos;
  if (!p) return;
  const pt = map.project([p.lon, p.lat]);
  const pad = uiPadding();
  const h = map.getContainer().clientHeight;
  if (pt.y > h - pad.bottom - 28 || pt.y < pad.top + 28) focusOn(p.lon, p.lat);
}
