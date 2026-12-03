import Database from 'better-sqlite3';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join as pjoin } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backupNow, msUntilHour } from '../src/backup.js';
import { DEFAULT_PALETTE } from '../src/store.js';
import { join, setup, type T } from './helpers.js';

let t: T;
beforeEach(async () => { t = await setup(); });
afterEach(async () => { await t.close(); });

describe('backups', () => {
  it('writes a consistent snapshot with the keys a restore needs', async () => {
    await join(t, 'Ann', DEFAULT_PALETTE[0]);
    const dir = await backupNow(t.ctx.db, t.cfg.dataDir, 14, new Date(2026, 11, 7, 3, 0));
    expect(dir).toBe(pjoin(t.cfg.dataDir, 'backups', '2026-12-07'));
    for (const f of ['corduroy.db', 'secret.key', 'vapid.json']) expect(existsSync(pjoin(dir, f))).toBe(true);
    expect(readFileSync(pjoin(dir, 'secret.key'), 'utf8')).toBe(readFileSync(pjoin(t.cfg.dataDir, 'secret.key'), 'utf8'));
    const snap = new Database(pjoin(dir, 'corduroy.db'), { readonly: true });
    expect(snap.prepare('SELECT name FROM riders').all()).toEqual([{ name: 'Ann' }]);
    snap.close();
    // Running again the same day replaces that day's backup.
    expect(await backupNow(t.ctx.db, t.cfg.dataDir, 14, new Date(2026, 11, 7, 15, 0))).toBe(dir);
  });

  it('keeps the newest 14', async () => {
    const root = pjoin(t.cfg.dataDir, 'backups');
    for (let d = 1; d <= 16; d++) mkdirSync(pjoin(root, `2026-11-${String(d).padStart(2, '0')}`), { recursive: true });
    await backupNow(t.ctx.db, t.cfg.dataDir, 14, new Date(2026, 11, 7, 3, 0));
    const left = readdirSync(root).sort();
    expect(left).toHaveLength(14);
    expect(left[0]).toBe('2026-11-04');
    expect(left.at(-1)).toBe('2026-12-07');
  });

  it('runs at the next 03:00', () => {
    expect(msUntilHour(3, new Date(2026, 11, 7, 2, 30))).toBe(30 * 60_000);
    expect(msUntilHour(3, new Date(2026, 11, 7, 3, 0))).toBe(24 * 3_600_000);
    expect(msUntilHour(3, new Date(2026, 11, 7, 23, 0))).toBe(4 * 3_600_000);
  });
});
