// Garmin FIT import: the watch's track goes in as source `garmin`, and
// processing prefers it where it overlaps the phone.
import { createHash, randomUUID } from 'node:crypto';
import { Decoder, Stream } from '@garmin/fitsdk';
import type { DB } from './db.js';
import type { Point } from './contract.js';
import type { Hub } from './hub.js';
import { SRC, type Ingest } from './ingest.js';
import type { RiderRow } from './store.js';

export type FitImportResult = { import_id: string; points: number; dropped: number; start: number; end: number; duplicate: boolean };

const SEMI = 180 / 2 ** 31;

export class FitError extends Error {}

/** Track points from FIT bytes. Throws FitError when the file cannot be read. */
export function readFit(bytes: Buffer): Point[] {
  const decoder = new Decoder(Stream.fromBuffer(bytes));
  if (!decoder.isFIT()) throw new FitError('Not a FIT file.');
  const { messages, errors } = decoder.read({ applyScaleAndOffset: true, expandComponents: true, convertDateTimesToDates: true, mergeHeartRates: false });
  const records = (messages as { recordMesgs?: Array<Record<string, unknown>> }).recordMesgs ?? [];
  if (!records.length && errors.length) throw new FitError(`FIT file could not be read: ${String(errors[0])}`);
  const out: Point[] = [];
  for (const r of records) {
    const ts = r.timestamp instanceof Date ? r.timestamp.getTime() : NaN;
    const la = r.positionLat, lo = r.positionLong;
    if (!Number.isFinite(ts) || typeof la !== 'number' || typeof lo !== 'number') continue;
    const p: Point = { t: ts, lat: la * SEMI, lon: lo * SEMI };
    if (Math.abs(p.lat) > 90 || Math.abs(p.lon) > 180 || ts < 0) continue;
    const alt = typeof r.enhancedAltitude === 'number' ? r.enhancedAltitude : r.altitude;
    if (typeof alt === 'number' && Number.isFinite(alt)) p.alt = alt;
    const spd = typeof r.enhancedSpeed === 'number' ? r.enhancedSpeed : r.speed;
    if (typeof spd === 'number' && Number.isFinite(spd) && spd >= 0) p.spd = spd;
    out.push(p);
  }
  return out;
}

/**
 * Imports a FIT file. Points are keyed by rider, source and time, so running
 * the same file again stores nothing twice; that is what makes it idempotent.
 * A file is remembered only once it stored something, so a file sent before
 * its trip existed can be sent again later.
 */
export function importFit(db: DB, ingest: Ingest, hub: Hub, rider: RiderRow, bytes: Buffer): FitImportResult {
  const sha = createHash('sha256').update(bytes).digest('hex');
  const points = readFit(bytes);
  if (!points.length) throw new FitError('The file has no positions.');
  let start = Infinity, end = -Infinity;
  for (const p of points) { if (p.t < start) start = p.t; if (p.t > end) end = p.t; }
  const r = ingest.storePoints(rider, SRC.garmin, points);
  const prior = db.prepare('SELECT result FROM fit_imports WHERE rider_id = ? AND sha256 = ?').get(rider.id, sha) as { result: string } | undefined;
  if (r.accepted === 0 && r.duplicates > 0) {
    if (prior) return { ...(JSON.parse(prior.result) as FitImportResult), duplicate: true };
    return { import_id: randomUUID(), points: 0, dropped: r.dropped + r.rejected, start, end, duplicate: true };
  }
  // Fixes with a broken time or accuracy count as dropped here (FIT results have no `rejected`).
  const result: FitImportResult = { import_id: randomUUID(), points: r.accepted, dropped: r.dropped + r.rejected, start, end, duplicate: false };
  if (r.accepted > 0) {
    db.prepare(
      `INSERT INTO fit_imports (id, rider_id, sha256, result, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(rider_id, sha256) DO UPDATE SET id = excluded.id, result = excluded.result, created_at = excluded.created_at`,
    ).run(result.import_id, rider.id, sha, JSON.stringify(result), Date.now());
  }
  for (const t of r.touched.values()) hub.broadcast(t.groupId, { type: 'day_updated', trip_id: t.tripId, date: t.day, rider_id: t.riderId });
  return result;
}
