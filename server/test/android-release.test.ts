import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { androidRelease } from '../src/android-release.js';

describe('android release info', () => {
  it('404s until both the apk and its version file exist, then reports size and sha256', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'corduroy-test-apk-'));
    try {
      await expect(androidRelease(dir)).rejects.toMatchObject({ status: 404 });
      const bytes = Buffer.from('not really an apk');
      writeFileSync(join(dir, 'corduroy.apk'), bytes);
      await expect(androidRelease(dir)).rejects.toMatchObject({ status: 404 });
      writeFileSync(join(dir, 'android.json'), JSON.stringify({ version_code: 5, version_name: '0.3.2' }));
      const r = await androidRelease(dir);
      expect(r).toEqual({
        version_code: 5, version_name: '0.3.2', url: '/corduroy.apk?v=5', bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
