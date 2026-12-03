// Prints which lifts lead to each named run of a package folder, for a look
// at how the access file comes out: npx tsx scripts/access-check.ts <package dir> [run name...]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeAccess } from '../src/access.js';

const dir = process.argv[2];
if (!dir) {
  console.error('usage: npx tsx scripts/access-check.ts <package dir> [run name...]');
  process.exit(2);
}
const load = (f: string) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as GeoJSON.FeatureCollection;
const runs = load('runs.geojson');
const lifts = load('lifts.geojson');
const t0 = Date.now();
const a = computeAccess({ runs, lifts }, 'check');
const ms = Date.now() - t0;
const liftName = new Map(lifts.features.map((f) => [String(f.properties?.osm_id), String(f.properties?.name ?? f.properties?.ref ?? '?')]));
const wanted = process.argv.slice(3).map((s) => s.toLowerCase());
let shown = 0;
for (const f of runs.features) {
  const id = String(f.properties?.osm_id);
  const name = String(f.properties?.name ?? '');
  if (!name || (wanted.length && !wanted.some((w) => name.toLowerCase().includes(w)))) continue;
  if (!wanted.length && shown >= 40) continue;
  shown++;
  console.log(`${name} (${id}): ${(a.runs[id] ?? []).map((l) => liftName.get(l)).join(', ') || '-'}`);
}
console.log(`${Object.keys(a.runs).length} of ${runs.features.length} runs have a lift, ${ms} ms`);
