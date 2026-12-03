// Phone screenshots of a real resort: the Snow look as it finishes loading,
// and the same map with the terrain shading and contours held back (what
// shows for a moment before the elevation tiles arrive). Read-only proxy.
//   npm run build && node dev/look-flat.mjs https://your.server [out-dir] ["Resort name"]
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const [server, outArg, resortName = 'Vail'] = process.argv.slice(2);
if (!server) { console.error('usage: node dev/look-flat.mjs https://server [out-dir] ["Resort"]'); process.exit(2); }
const OUT = resolve(outArg ?? join(here, '..', 'docs', 'screenshots', 'flat'));
mkdirSync(OUT, { recursive: true });
const PORT = 8980 + Math.floor(Math.random() * 9);

let mock = null;
let browser = null;
const cleanup = async () => { try { await browser?.close(); } catch { /* gone */ } if (mock && mock.exitCode === null) mock.kill('SIGTERM'); };
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });

try {
  mock = spawn(process.execPath, [join(here, 'mock-server.mjs')], { env: { ...process.env, PORT: String(PORT), MOCK_PROXY: server }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => mock.stdout.on('data', (d) => String(d).includes('mock Corduroy') && r()));
  browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US', timezoneId: 'America/Denver', serviceWorkers: 'block' });
  await ctx.addInitScript(() => { localStorage.setItem('corduroy.mapLook', 'snow'); localStorage.setItem('corduroy.3d', '0'); });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('page error:', String(e)));
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'load' });
  await page.waitForSelector('.topbar-title', { timeout: 30_000 });
  await page.waitForTimeout(3000);
  if ((await page.locator('.topbar-title').textContent()) !== resortName) {
    await page.locator('.topbar-text').click();
    await page.locator('.popover .resorts .day-row', { hasText: resortName }).click();
  }
  await page.waitForFunction((n) => document.querySelector('.topbar-title')?.textContent === n, resortName, { timeout: 30_000 });
  const settle = async (ms) => {
    await page.waitForTimeout(1500);
    await page.waitForFunction(() => window.corduroyMap.areTilesLoaded() && !window.corduroyMap.isMoving(), null, { timeout: 90_000, polling: 500 }).catch(() => {});
    await page.waitForTimeout(ms);
  };
  const shading = (on) => page.evaluate((v) => {
    const m = window.corduroyMap;
    for (const id of ['hillshade', 'contours', 'contours-label']) if (m.getLayer(id)) m.setLayoutProperty(id, 'visibility', v ? 'visible' : 'none');
    if (m.getLayer('boundary-fill')) m.setPaintProperty('boundary-fill', 'fill-opacity', v ? 0.35 : 0.35);
  }, on);
  const both = async (label) => {
    await shading(true); await settle(1500);
    await page.screenshot({ path: join(OUT, `${label}-shaded.png`) });
    await shading(false); await settle(800);
    await page.screenshot({ path: join(OUT, `${label}-flat.png`) });
    await shading(true);
  };
  await settle(2000);
  await both('overview');
  await page.evaluate(() => window.corduroyMap.easeTo({ zoom: window.corduroyMap.getZoom() + 1.6, duration: 0 }));
  await both('close');
  console.log('saved', OUT);
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  await cleanup();
}
