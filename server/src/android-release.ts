import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ApiError } from './errors.js';

/**
 * The newest Android app on this server, for the app's own updater.
 * The APK is <apkDir>/corduroy.apk; its version sits beside it in
 * <apkDir>/android.json as {"version_code": 5, "version_name": "0.3.2"}.
 * The sha256 is computed once per file change.
 */
export interface AndroidRelease { version_code: number; version_name: string; url: string; bytes: number; sha256: string }

let cache: { key: string; sha256: string } | null = null;

async function sha256Of(path: string): Promise<string> {
  const h = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    createReadStream(path).on('data', (c) => h.update(c)).on('end', () => resolve()).on('error', reject);
  });
  return h.digest('hex');
}

export async function androidRelease(apkDir: string): Promise<AndroidRelease> {
  const apk = join(apkDir, 'corduroy.apk');
  const meta = join(apkDir, 'android.json');
  if (!existsSync(apk) || !existsSync(meta)) throw new ApiError(404, 'not_found', 'The Android app is not on this server yet.');
  let info: { version_code?: unknown; version_name?: unknown };
  try { info = JSON.parse(readFileSync(meta, 'utf8')); } catch { throw new ApiError(404, 'not_found', 'The Android app is not on this server yet.'); }
  if (typeof info.version_code !== 'number' || typeof info.version_name !== 'string') {
    throw new ApiError(404, 'not_found', 'The Android app is not on this server yet.');
  }
  const st = statSync(apk);
  const key = `${st.size}:${st.mtimeMs}`;
  if (!cache || cache.key !== key) cache = { key, sha256: await sha256Of(apk) };
  return { version_code: info.version_code, version_name: info.version_name, url: `/corduroy.apk?v=${info.version_code}`, bytes: st.size, sha256: cache.sha256 };
}
