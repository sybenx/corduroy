// Daily backups into <data>/backups/<date>/: a consistent snapshot of the
// database plus the keys a restore needs. Photos and videos are already
// plain files under <data>/media, so copying that folder alongside is enough.
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DB } from './db.js';

const DATED = /^\d{4}-\d{2}-\d{2}$/;

function localDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Writes today's backup (replacing an earlier one from today) and keeps the newest `keep`. */
export async function backupNow(db: DB, dataDir: string, keep = 14, now = new Date()): Promise<string> {
  const root = join(dataDir, 'backups');
  mkdirSync(root, { recursive: true });
  const day = localDay(now);
  const tmp = join(root, `.tmp-${day}-${process.pid}-${Date.now()}`);
  mkdirSync(tmp, { recursive: true });
  try {
    await db.backup(join(tmp, 'corduroy.db'));
    for (const f of ['secret.key', 'vapid.json']) {
      if (existsSync(join(dataDir, f))) copyFileSync(join(dataDir, f), join(tmp, f));
    }
    const final = join(root, day);
    rmSync(final, { recursive: true, force: true });
    renameSync(tmp, final);
    const dated = readdirSync(root).filter((d) => DATED.test(d)).sort();
    for (const old of dated.slice(0, Math.max(0, dated.length - keep))) rmSync(join(root, old), { recursive: true, force: true });
    return final;
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

/** Milliseconds from `now` to the next `hour`:00 local time. */
export function msUntilHour(hour: number, now = new Date()): number {
  const next = new Date(now);
  next.setHours(hour, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

/** Backs up now and every day at `hour`:00 (server local time). */
export function scheduleBackups(db: DB, dataDir: string, keep: number, hour: number, log: { info: (o: object, m: string) => void; error: (o: object, m: string) => void }): () => void {
  let timer: NodeJS.Timeout | null = null;
  const run = () => backupNow(db, dataDir, keep).then(
    (path) => log.info({ path }, 'backup written'),
    (err) => log.error({ err }, 'backup failed'),
  );
  const next = () => {
    timer = setTimeout(() => { void run().finally(next); }, msUntilHour(hour));
    timer.unref();
  };
  void run();
  next();
  return () => { if (timer) clearTimeout(timer); };
}
