import { join, resolve } from 'node:path';

function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
}

export interface Config {
  port: number;
  host: string;
  dataDir: string;
  dbPath: string;
  packagesDir: string;
  apkDir: string;
  webDir: string;
  /** Fastify trustProxy value: which peers may set X-Forwarded-*. */
  trustProxy: string | boolean;
  keepaliveMs: number;
  processDebounceMs: number;
  processMaxWaitMs: number;
  staleCheckMs: number;
  /** Failed code attempts allowed per IP per window. */
  codeAttempts: number;
  codeWindowMs: number;
  /** Wrong codes allowed from all addresses together per window. */
  codeGlobalAttempts: number;
  defaultGroupId: string | null;
  logLevel: string;
  /** Contact sent with web pushes (mailto: or https:). */
  vapidSubject: string;
  /** Firebase service account JSON; default: the first .json in <data>/secrets. */
  fcmServiceAccount: string | null;
  /** Daily backups kept in <data>/backups. 0 turns backups off. */
  backupKeep: number;
  /** Local hour of the daily backup. */
  backupHour: number;
  /** New photos and videos are refused below this much free space in <data>. */
  minFreeBytes: number;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const dataDir = resolve(overrides.dataDir ?? process.env.DATA_DIR ?? './data');
  const tp = process.env.TRUST_PROXY;
  const base: Config = {
    port: num('PORT', 8080),
    host: process.env.HOST ?? '0.0.0.0',
    dataDir,
    dbPath: join(dataDir, 'corduroy.db'),
    packagesDir: join(dataDir, 'packages'),
    apkDir: join(dataDir, 'apk'),
    webDir: resolve(process.env.WEB_DIR ?? './web'),
    // Default: trust only the local and private networks the reverse proxy
    // (a tunnel container or a proxy on the LAN) connects from.
    trustProxy: tp === undefined || tp === '' ? 'loopback,linklocal,uniquelocal' : tp === 'true' ? true : tp === 'false' ? false : tp,
    keepaliveMs: num('SSE_KEEPALIVE_MS', 20_000),
    processDebounceMs: num('PROCESS_DEBOUNCE_MS', 20_000),
    processMaxWaitMs: num('PROCESS_MAX_WAIT_MS', 120_000),
    staleCheckMs: num('STALE_CHECK_MS', 10_000),
    codeAttempts: num('CODE_ATTEMPTS', 10),
    codeWindowMs: num('CODE_WINDOW_MS', 10 * 60_000),
    codeGlobalAttempts: num('CODE_GLOBAL_ATTEMPTS', 100),
    defaultGroupId: process.env.DEFAULT_GROUP_ID || null,
    logLevel: process.env.LOG_LEVEL ?? 'info',
    vapidSubject: process.env.VAPID_SUBJECT || 'https://ski.aaro.cc',
    fcmServiceAccount: process.env.FCM_SERVICE_ACCOUNT || null,
    backupKeep: num('BACKUP_KEEP', 14),
    backupHour: num('BACKUP_HOUR', 3),
    minFreeBytes: num('MIN_FREE_BYTES', 5 * 1024 ** 3),
  };
  const cfg = { ...base, ...overrides };
  if (overrides.dataDir) {
    cfg.dbPath = overrides.dbPath ?? join(dataDir, 'corduroy.db');
    cfg.packagesDir = overrides.packagesDir ?? join(dataDir, 'packages');
    cfg.apkDir = overrides.apkDir ?? join(dataDir, 'apk');
  }
  return cfg;
}
