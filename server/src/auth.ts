import { createHash, createHmac, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as (pw: string, salt: string, len: number) => Promise<Buffer>;
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Server secret, made once and kept in the data volume. */
export function loadSecret(path: string): Buffer {
  if (existsSync(path)) {
    const text = readFileSync(path, 'utf8').trim();
    // Never run on a damaged key: every token and signed link depends on it.
    if (!/^[0-9a-f]{64}$/i.test(text)) throw new Error(`${path} is not a 32-byte hex key; restore it from a backup, or delete it to start over (every device must join again)`);
    return Buffer.from(text, 'hex');
  }
  mkdirSync(dirname(path), { recursive: true });
  const s = randomBytes(32);
  writeFileSync(path, s.toString('hex') + '\n', { mode: 0o600 });
  return s;
}

/**
 * A device's token is derived from its id, so a retried join returns the same
 * token while only its hash is stored.
 */
export function deviceToken(secret: Buffer, deviceId: string): string {
  return 'cdr_' + createHmac('sha256', secret).update(`device:${deviceId}`).digest('base64url');
}

export function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Codes are matched ignoring case and surrounding spaces. */
export function normalizeCode(code: string): string {
  return code.trim().toLowerCase();
}

export function hashCode(code: string, salt?: string): { salt: string; hash: string } {
  const s = salt ?? randomBytes(16).toString('hex');
  const hash = scryptSync(normalizeCode(code), s, 32).toString('hex');
  return { salt: s, hash };
}

/** Off the main thread (libuv pool), so a burst of code checks never stalls pings. */
export async function checkCode(code: string, salt: string, hash: string): Promise<boolean> {
  const got = await scryptAsync(normalizeCode(code), salt, 32);
  const want = Buffer.from(hash, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Bearer token, or the password of Basic auth (OwnTracks). */
export function tokenFromHeader(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^(\w+)\s+(.+)$/.exec(header.trim());
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  if (scheme === 'bearer') return m[2].trim();
  if (scheme === 'basic') {
    const decoded = Buffer.from(m[2].trim(), 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    return i >= 0 ? decoded.slice(i + 1) : null;
  }
  return null;
}
