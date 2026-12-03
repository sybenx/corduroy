// Screenshots of a real resort in the Snow look, read-only: serves this build
// and passes GET /api and /packages to a real server (nothing is posted).
//   npm run build && node dev/look-snow.mjs https://your.server "Resort name"
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const [server, resortName = 'Vail'] = process.argv.slice(2);
if (!server) { console.error('usage: node dev/look-snow.mjs https://server "Resort"'); process.exit(2); }
const OUT = join(here, '..', 'docs', 'screenshots');
mkdirSync(OUT, { recursive: true });
const PORT = 8990 + Math.floor(Math.random() * 9);
const slug = resortName.toLowerCase().replace(/[^a-z0-9]+/g, '-');

let mock = null;
let browser = null;
const cleanup = async () => { try { await browser?.close(); } catch { /* gone */ } if (mock && mock.exitCode === null) mock.kill('SIGTERM'); };
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });

try {
  mock = spawn(process.execPath, [join(here, 'mock-server.mjs')], { env: { ...process.env, PORT: String(PORT), MOCK_PROXY: server }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => mock.stdout.on('data', (d) => String(d).includes('mock Corduroy') && r()));
  browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const sizes = {
    phone: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
    desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  };
  for (const [name, opts] of Object.entries(sizes)) {
    const ctx = await browser.newContext({ ...opts, locale: 'en-US', timezoneId: 'America/Denver', serviceWorkers: 'block' });
    await ctx.addInitScript(() => { localStorage.setItem('corduroy.mapLook', 'snow'); localStorage.setItem('corduroy.3d', '0'); });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log('page error:', String(e)));
    await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'load' });
    await page.waitForSelector('.topbar-title', { timeout: 30_000 });
    await page.waitForTimeout(3000);
    if ((await page.locator('.topbar-title').textContent()) !== resortName) {
      // Trips are showing: look around from the picker.
      await page.locator('.topbar-text').click();
      await page.locator('.popover .resorts .day-row', { hasText: resortName }).click();
    }
    await page.waitForFunction((n) => document.querySelector('.topbar-title')?.textContent === n, resortName, { timeout: 30_000 });
    const settle = async (ms) => {
      await page.waitForTimeout(1500);
      await page.waitForFunction(() => window.corduroyMap.areTilesLoaded() && !window.corduroyMap.isMoving(), null, { timeout: 90_000, polling: 500 }).catch(() => {});
      await page.waitForTimeout(ms);
    };
    await settle(2000);
    await page.screenshot({ path: join(OUT, `${name}-snow-${slug}-2d.png`) });
    // Closer in, still flat.
    await page.evaluate(() => window.corduroyMap.easeTo({ zoom: window.corduroyMap.getZoom() + 1.6, duration: 0 }));
    await settle(2000);
    await page.screenshot({ path: join(OUT, `${name}-snow-${slug}-2d-close.png`) });
    // 3D.
    await page.evaluate(() => window.corduroyMap.easeTo({ zoom: window.corduroyMap.getZoom() - 1.6, duration: 0 }));
    await page.locator('.ctl[title="Map"]').click();
    await page.locator('.map-menu .toggle').click();
    await page.locator('.map-menu .scrim, .scrim.clear').first().click({ force: true }).catch(() => {});
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.corduroyMap.getPitch() > 40, null, { timeout: 60_000, polling: 500 }).catch(() => {});
    await settle(3000);
    await page.screenshot({ path: join(OUT, `${name}-snow-${slug}-3d.png`) });
    console.log('saved', name);
    await ctx.close();
  }
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  await cleanup();
}
