// Map look. A clean neutral base so the map reads well with only a boundary;
// imagery and terrain sit underneath when the resort package has them.
import type { StyleSpecification, ExpressionSpecification } from 'maplibre-gl';

export const C = {
  bg: '#e8eaed',
  inside: '#f8f9fa',
  boundary: '#7b8594',
  label: '#2b3038',
  halo: '#ffffff',
  lift: '#363c47',
};

// North American trail colors, keyed by OSM piste:difficulty.
export const DIFFICULTY_COLOR: Record<string, string> = {
  novice: '#1f9d55',
  easy: '#1f9d55',
  intermediate: '#2368e1',
  advanced: '#1b1f26',
  expert: '#1b1f26',
  freeride: '#e07b00',
  extreme: '#d93025',
};
const UNKNOWN = '#8a929e';

export const diffColor: ExpressionSpecification = [
  'match', ['get', 'difficulty'],
  ...Object.entries(DIFFICULTY_COLOR).flat(),
  UNKNOWN,
] as unknown as ExpressionSpecification;

export function baseStyle(glyphs: string): StyleSpecification {
  return {
    version: 8,
    glyphs,
    sources: {
      boundary: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      runs: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      lifts: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      stations: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      tracks: { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, tolerance: 0.3 },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': C.bg } },
      // (imagery + hillshade get inserted here, before 'boundary-fill')
      { id: 'boundary-fill', type: 'fill', source: 'boundary', paint: { 'fill-color': C.inside, 'fill-opacity': 1 } },
      {
        id: 'boundary-glow', type: 'line', source: 'boundary',
        paint: { 'line-color': '#ffffff', 'line-width': 10, 'line-blur': 8, 'line-opacity': 0.9 },
      },
      {
        id: 'boundary-line', type: 'line', source: 'boundary',
        layout: { 'line-join': 'round' },
        paint: { 'line-color': C.boundary, 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 15, 2], 'line-dasharray': [3, 2], 'line-opacity': 0.8 },
      },
      // Runs: white casing, then the colored line.
      {
        id: 'runs-casing', type: 'line', source: 'runs',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#ffffff', 'line-opacity': 0.9, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 2.5, 14, 5, 17, 10] },
      },
      {
        id: 'runs', type: 'line', source: 'runs',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        filter: ['!=', ['get', 'difficulty'], 'freeride'],
        paint: { 'line-color': diffColor, 'line-opacity': 0.75, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 1.2, 14, 2.4, 17, 5] },
      },
      {
        id: 'runs-freeride', type: 'line', source: 'runs',
        layout: { 'line-join': 'round' },
        filter: ['==', ['get', 'difficulty'], 'freeride'],
        paint: { 'line-color': diffColor, 'line-opacity': 0.75, 'line-dasharray': [2, 1.2], 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 1.2, 14, 2.4, 17, 5] },
      },
      // Lifts: a thin dark cable with tick marks, stations as dots.
      {
        id: 'lifts-casing', type: 'line', source: 'lifts',
        paint: { 'line-color': '#ffffff', 'line-opacity': 0.85, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 3, 15, 5] },
      },
      {
        id: 'lifts', type: 'line', source: 'lifts',
        paint: { 'line-color': C.lift, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 1, 15, 1.8] },
      },
      {
        id: 'lifts-ticks', type: 'line', source: 'lifts',
        minzoom: 13,
        paint: { 'line-color': C.lift, 'line-width': ['interpolate', ['linear'], ['zoom'], 13, 4, 16, 7], 'line-dasharray': [0.25, 8] },
      },
      {
        id: 'stations', type: 'circle', source: 'stations',
        minzoom: 12,
        paint: { 'circle-color': '#ffffff', 'circle-stroke-color': C.lift, 'circle-stroke-width': 1.6, 'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 2.5, 16, 4.5] },
      },
      // Rider tracks.
      {
        id: 'tracks-casing', type: 'line', source: 'tracks',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#ffffff', 'line-opacity': ['get', 'opacity'], 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 4, 15, 8, 17, 11] },
      },
      {
        id: 'tracks', type: 'line', source: 'tracks',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-opacity': ['get', 'opacity'], 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 2.2, 15, 4.5, 17, 7] },
      },
      // Labels on top.
      {
        id: 'runs-label', type: 'symbol', source: 'runs',
        minzoom: 11.5,
        layout: {
          'symbol-placement': 'line',
          'symbol-spacing': 260,
          'text-field': ['get', 'name'],
          'text-font': ['inter-500'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 13, 11, 16, 13.5],
          'text-letter-spacing': 0.01,
          'text-max-angle': 35,
          'text-padding': 4,
          'text-offset': [0, -0.85],
        },
        paint: {
          'text-color': ['match', ['get', 'difficulty'], ['novice', 'easy'], '#147a3f', 'intermediate', '#1a4fb0', ['freeride'], '#a35800', '#1b1f26'],
          'text-halo-color': C.halo,
          'text-halo-width': 1.6,
        },
      },
      {
        id: 'lifts-label', type: 'symbol', source: 'lifts',
        minzoom: 12,
        layout: {
          'symbol-placement': 'line-center',
          'text-field': ['get', 'name'],
          'text-font': ['inter-700'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 13, 10.5, 16, 12.5],
          'text-letter-spacing': 0.04,
          'text-transform': 'uppercase',
          'text-offset': [0, -0.9],
          'text-max-angle': 30,
        },
        paint: { 'text-color': C.lift, 'text-halo-color': C.halo, 'text-halo-width': 1.6 },
      },
    ],
  };
}
