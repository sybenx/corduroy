// Admin CLI. In the container: docker exec corduroy node dist/cli.js <command>
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { TUNABLE_DEFAULTS } from './contract.js';
import { openDb } from './db.js';
import { createResort, importPackage } from './packages.js';
import { Store, type GroupRow, type ResortRow } from './store.js';
import { isDate } from './time.js';
import { createTrip, removeTrip, TripError } from './trips.js';
import { removeResort } from './admin.js';
import { backupNow } from './backup.js';
import { isHttpsUrl } from './routes-organizer.js';
import { join } from 'node:path';

const dataDirOf = () => loadConfig().dataDir;

const HELP = `Corduroy admin

  group create --name NAME --code CODE [--palette "#e6194b,#3cb44b,..."]
  group list
  group set-code --group GROUP --code CODE
  group default --group GROUP
  group tunables --group GROUP [--set key=value ...] [--reset]

  resort create --name NAME --boundary FILE.geojson --timezone America/Denver
                --lifts-close 16:00 [--buffer-m 200]
  resort import --dir PACKAGE_DIR [--id RESORT_ID] [--name NAME] [--timezone TZ]
                [--lifts-close HH:MM] [--buffer-m M]
  resort list
  resort set-status-url --id RESORT_ID --url https://... (or --url none to clear)
  resort remove --id RESORT_ID
                (repair: removes the resort, its trips with their data, and its map)

  trip create --group GROUP --resort RESORT --start YYYY-MM-DD --end YYYY-MM-DD
                (repair only: trips build themselves from what riders record)
  trip remove --id TRIP_ID
                (repair: removes the trip with its tracks, events, photos and videos;
                 its messages stay, without a trip)
  trip list [--group GROUP]

  rider list [--group GROUP]

  backup now    (also runs on start and daily; keeps the newest 14 in $DATA_DIR/backups)

GROUP and RESORT take an id or an exact name. Data lives in $DATA_DIR (default ./data).
`;

class UsageError extends Error {}

async function main(argv: string[]): Promise<void> {
  const [noun, verb, ...rest] = argv;
  if (!noun || noun === 'help' || noun === '--help' || noun === '-h') {
    process.stdout.write(HELP);
    return;
  }
  if (noun === 'backup' && verb === 'now') {
    const cfg = loadConfig();
    const db = openDb(cfg.dbPath);
    try {
      process.stdout.write(`backup written to ${await backupNow(db, cfg.dataDir, cfg.backupKeep || 14)}\n`);
    } finally {
      db.close();
    }
    return;
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      name: { type: 'string' },
      code: { type: 'string' },
      palette: { type: 'string' },
      group: { type: 'string' },
      set: { type: 'string', multiple: true },
      reset: { type: 'boolean' },
      boundary: { type: 'string' },
      timezone: { type: 'string' },
      'lifts-close': { type: 'string' },
      'buffer-m': { type: 'string' },
      dir: { type: 'string' },
      id: { type: 'string' },
      resort: { type: 'string' },
      start: { type: 'string' },
      end: { type: 'string' },
      url: { type: 'string' },
    },
    strict: true,
  });
  const cfg = loadConfig();
  const db = openDb(cfg.dbPath);
  const store = new Store(db);
  try {
    run(store, cfg.packagesDir, `${noun} ${verb ?? ''}`.trim(), values);
  } finally {
    db.close();
  }
}

type Values = Record<string, string | string[] | boolean | undefined>;

function need(v: Values, key: string): string {
  const x = v[key];
  if (typeof x !== 'string' || !x) throw new UsageError(`--${key} is required`);
  return x;
}

function findGroup(store: Store, ref: string): GroupRow {
  const g = store.getGroup(ref) ?? store.listGroups().find((x) => x.name === ref);
  if (!g) throw new UsageError(`no group "${ref}"`);
  return g;
}

function findResort(store: Store, ref: string): ResortRow {
  const r = store.getResort(ref) ?? store.listResorts().find((x) => x.name === ref);
  if (!r) throw new UsageError(`no resort "${ref}"`);
  return r;
}

function bufferM(v: Values): number | undefined {
  const s = v['buffer-m'];
  if (typeof s !== 'string') return undefined;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) throw new UsageError('--buffer-m must be 0 or more');
  return n;
}

function run(store: Store, packagesDir: string, cmd: string, v: Values): void {
  const out = (s: string) => process.stdout.write(s + '\n');
  switch (cmd) {
    case 'group create': {
      const name = need(v, 'name');
      const code = need(v, 'code');
      const palette = typeof v.palette === 'string' ? v.palette.split(',').map((c) => c.trim().toLowerCase()) : undefined;
      if (palette && !palette.every((c) => /^#[0-9a-f]{6}$/.test(c))) throw new UsageError('--palette takes colors like #e6194b');
      const g = store.createGroup(name, code, palette);
      out(`group ${g.id} "${g.name}" created`);
      if (store.defaultGroupId(null) === g.id) out('it is the default group');
      return;
    }
    case 'group list': {
      const def = store.defaultGroupId(null);
      for (const g of store.listGroups()) {
        out(`${g.id}  ${g.name}${g.id === def ? '  (default)' : ''}  riders=${store.ridersOf(g.id).length}  tunables=${g.tunables}`);
      }
      return;
    }
    case 'group set-code': {
      const g = findGroup(store, need(v, 'group'));
      store.setGroupCode(g.id, need(v, 'code'));
      out(`code changed for "${g.name}"; devices that already joined keep working`);
      return;
    }
    case 'group default': {
      const g = findGroup(store, need(v, 'group'));
      store.setDefaultGroup(g.id);
      out(`default group is now "${g.name}"`);
      return;
    }
    case 'group tunables': {
      const g = findGroup(store, need(v, 'group'));
      let cur = v.reset ? {} : (JSON.parse(g.tunables) as Record<string, number>);
      for (const kv of (v.set as string[] | undefined) ?? []) {
        const [k, val] = kv.split('=');
        if (!(k in TUNABLE_DEFAULTS)) throw new UsageError(`unknown tunable ${k}; known: ${Object.keys(TUNABLE_DEFAULTS).join(', ')}`);
        const n = Number(val);
        if (!Number.isFinite(n)) throw new UsageError(`${k} needs a number`);
        cur = { ...cur, [k]: n };
      }
      store.setTunables(g.id, cur);
      out(JSON.stringify(store.tunables(store.getGroup(g.id)!), null, 2));
      return;
    }
    case 'resort create': {
      const file = need(v, 'boundary');
      const r = createResort(store, packagesDir, {
        id: typeof v.id === 'string' ? v.id : undefined,
        name: need(v, 'name'),
        timezone: need(v, 'timezone'),
        liftsClose: need(v, 'lifts-close'),
        bufferM: bufferM(v) ?? 200,
      }, JSON.parse(readFileSync(file, 'utf8')));
      out(`resort ${r.id} "${r.name}" created, package ${r.package_version}`);
      return;
    }
    case 'resort import': {
      const r = importPackage(store, packagesDir, need(v, 'dir'), {
        id: typeof v.id === 'string' ? v.id : undefined,
        name: typeof v.name === 'string' ? v.name : undefined,
        timezone: typeof v.timezone === 'string' ? v.timezone : undefined,
        liftsClose: typeof v['lifts-close'] === 'string' ? v['lifts-close'] : undefined,
        bufferM: bufferM(v),
      });
      out(`resort ${r.id} "${r.name}" imported, package ${r.package_version}`);
      return;
    }
    case 'resort set-status-url': {
      const id = need(v, 'id');
      if (!store.getResort(id)) throw new UsageError(`no resort ${id}`);
      const url = need(v, 'url');
      if (url !== 'none' && !isHttpsUrl(url)) throw new UsageError('--url must be an https link (or none to clear)');
      const r = store.setStatusUrl(id, url === 'none' ? null : url);
      out(`resort ${r.id} "${r.name}" status page: ${r.status_url ?? '(none)'}`);
      return;
    }
    case 'resort remove': {
      const id = need(v, 'id');
      if (!store.getResort(id)) throw new UsageError(`no resort ${id}`);
      const counts = removeResort(store.db, dataDirOf(), packagesDir, id);
      out(`resort ${id} removed with ${counts.trips} trip(s)`);
      return;
    }
    case 'resort list': {
      for (const r of store.listResorts()) out(`${r.id}  ${r.name}  ${r.timezone}  lifts close ${r.lifts_close}  buffer ${r.buffer_m} m  package ${r.package_version}`);
      return;
    }
    case 'trip create': {
      const g = findGroup(store, need(v, 'group'));
      const r = findResort(store, need(v, 'resort'));
      const start = need(v, 'start');
      const end = need(v, 'end');
      if (!isDate(start) || !isDate(end)) throw new UsageError('dates are YYYY-MM-DD');
      // Same rules as starting a trip from the app.
      let t;
      try {
        t = createTrip(store.db, store, g.id, { resort_id: r.id, start_date: start, end_date: end });
      } catch (err) {
        if (err instanceof TripError) throw new UsageError(err.message);
        throw err;
      }
      out(`trip ${t.id}: "${g.name}" at ${r.name}, ${start} to ${end}`);
      return;
    }
    case 'trip remove': {
      const id = need(v, 'id');
      const trip = store.getTrip(id);
      if (!trip) throw new UsageError(`no trip ${id}`);
      const counts = removeTrip(store.db, join(dataDirOf(), 'media'), id);
      out(`trip ${id} removed: ${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(', ')}`);
      return;
    }
    case 'trip list': {
      const trips = typeof v.group === 'string' ? store.tripsOf(findGroup(store, v.group).id) : store.listTrips();
      for (const t of trips) {
        const view = store.tripView(t);
        out(`${t.id}  ${store.getGroup(t.group_id)?.name}  ${view.resort.name}  ${t.start_date}..${t.end_date}  ${view.status}`);
      }
      return;
    }
    case 'rider list': {
      const groups = typeof v.group === 'string' ? [findGroup(store, v.group)] : store.listGroups();
      for (const g of groups) for (const r of store.ridersOf(g.id)) out(`${r.id}  ${g.name}  ${r.name}  ${r.color}`);
      return;
    }
    default:
      throw new UsageError(`unknown command "${cmd}"`);
  }
}

main(process.argv.slice(2)).catch((err) => {
  if (err instanceof UsageError || (err as { code?: string }).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    process.stderr.write(`${(err as Error).message}\n\n${HELP}`);
  } else {
    process.stderr.write(`${(err as Error).message}\n`);
  }
  process.exit(1);
});
