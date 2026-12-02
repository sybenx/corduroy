import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSecret } from '../src/auth.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'corduroy-secret-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('server secret', () => {
  it('is made once with 32 bytes and read back the same', () => {
    const p = join(dir, 'secret.key');
    const s = loadSecret(p);
    expect(s.length).toBe(32);
    expect(readFileSync(p, 'utf8').trim()).toMatch(/^[0-9a-f]{64}$/);
    expect(loadSecret(p).equals(s)).toBe(true);
  });

  it('refuses an empty or truncated key', () => {
    const p = join(dir, 'secret.key');
    writeFileSync(p, '');
    expect(() => loadSecret(p)).toThrow(/32-byte/);
    writeFileSync(p, 'abcd1234\n');
    expect(() => loadSecret(p)).toThrow(/32-byte/);
  });
});
