// Headless screenshots of the built map against the mock server.
//   npm run build && npm run shots
// Starts the mock (one at a time), drives headless Chromium, and always shuts
// both down, also on failure.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, '..', 'docs', 'screenshots');
const PORT = 8790 + Math.floor(Math.random() * 100);
const BASE = `http://localhost:${PORT}`;
mkdirSync(OUT, { recursive: true });

let mock = null;
let browser = null;

async function startMock(scenario) {
  mock = spawn(process.execPath, [join(here, 'mock-server.mjs')], {
    env: { ...process.env, PORT: String(PORT), MOCK_SCENARIO: scenario, MOCK_PING_MS: '1500', MOCK_DAY_UPDATED_MS: '4000' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('mock did not start')), 30_000);
    mock.stdout.on('data', (d) => { if (String(d).includes('mock Corduroy')) { clearTimeout(t); resolve(); } });
    mock.on('exit', (c) => reject(new Error('mock exited ' + c)));
  });
}
function stopMock() {
  if (mock && mock.exitCode === null) mock.kill('SIGTERM');
  mock = null;
}
async function cleanup() {
  try { await browser?.close(); } catch { /* already gone */ }
  browser = null;
  stopMock();
}
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });
process.on('SIGTERM', async () => { await cleanup(); process.exit(143); });

const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const DESKTOP = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };

async function shoot(name, ctxOpts, steps) {
  const ctx = await browser.newContext({ ...ctxOpts, locale: 'en-US', timezoneId: 'America/Denver' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  try {
    await page.goto(BASE + '/', { waitUntil: 'load' });
    await page.waitForSelector('.rdot', { timeout: 20_000 }).catch(() => {});
    await page.waitForTimeout(2500); // tiles, labels, a few live pings
    if (name.includes('3d') || steps.some((s) => s.name.startsWith('3d'))) {
      // Wait for the tilt into 3D to finish.
      await page.waitForFunction(() => window.corduroyMap.getPitch() > 40 && !window.corduroyMap.isMoving(), null, { polling: 250, timeout: 30_000 });
    }
    for (const s of steps) {
      await s.run?.(page);
      await page.waitForTimeout(s.wait ?? 900);
      const file = join(OUT, `${name}-${s.name}.png`);
      await page.screenshot({ path: file });
      console.log('saved', file);
    }
    if (errors.length) console.log(`[${name}] page errors:\n  ` + errors.join('\n  '));
  } finally {
    await ctx.close();
  }
}

const tapRider = (rider) => async (page) => {
  await page.locator('.chip', { hasText: rider }).first().click();
};

// Token handover, live top-up and reconnect, checked in one phone page.
async function checkLiveBehaviour() {
  const ctx = await browser.newContext({ ...PHONE, locale: 'en-US', timezoneId: 'America/Denver' });
  const page = await ctx.newPage();
  const ok = (cond, what) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${what}`); if (!cond) process.exitCode = 1; };
  try {
    const streamAuth = page.waitForRequest((r) => r.url().includes('/api/stream') && !!r.headers()['authorization'], { timeout: 15_000 }).catch(() => null);
    await page.goto(BASE + '/?x=1#token=dev-token&keep=1', { waitUntil: 'load' });
    await page.waitForSelector('.rdot', { timeout: 20_000 });
    ok(!(await page.evaluate(() => location.hash.includes('token'))), 'token removed from the address bar');
    ok(await page.evaluate(() => location.hash === '#keep=1'), 'other fragment parts kept');
    ok((await page.evaluate(() => localStorage.getItem('corduroy.token'))) === 'dev-token', 'token stored');
    ok(!!(await streamAuth), 'live stream sent with the token header');
    const topUp = await page.waitForRequest((r) => /\/days\/\d{4}-\d{2}-\d{2}\?since=/.test(r.url()), { timeout: 15_000 }).catch(() => null);
    ok(!!topUp, 'day topped up after day_updated');
    const before = await page.evaluate(() => document.querySelector('.rdot')?.parentElement?.style.transform);
    await page.waitForTimeout(3500);
    const after = await page.evaluate(() => document.querySelector('.rdot')?.parentElement?.style.transform);
    ok(before !== after, 'a rider dot moved with live pings');
    // Server goes away: the map says so, then recovers on its own.
    stopMock();
    await page.waitForSelector('.pill.warn', { timeout: 60_000 });
    await page.screenshot({ path: join(OUT, 'phone-reconnecting.png') });
    console.log('saved', join(OUT, 'phone-reconnecting.png'));
    ok(true, 'shows Reconnecting when the server is gone');
    await startMock('full');
    await page.waitForSelector('.pill.live', { timeout: 45_000 }).then(() => ok(true, 'back to Live after the server returns'), () => ok(false, 'back to Live after the server returns'));
  } finally {
    await ctx.close();
  }
}

try {
  browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  await startMock('full');
  await shoot('phone', PHONE, [
    { name: 'live' },
    { name: 'rider', run: tapRider('Theo'), wait: 1500 },
    { name: 'stale', run: tapRider('Ava'), wait: 1500 },
  ]);
  await shoot('desktop', DESKTOP, [
    { name: 'live' },
    { name: 'rider', run: tapRider('Maya'), wait: 1500 },
  ]);
  await checkLiveBehaviour();
  stopMock();
  await startMock('boundary-only');
  await shoot('phone', PHONE, [{ name: 'boundary-only' }]);
  stopMock();
  await startMock('3d');
  await shoot('phone', PHONE, [{ name: '3d', wait: 4000 }]);
  await shoot('desktop', DESKTOP, [{ name: '3d', wait: 4000 }, { name: '3d-rider', run: tapRider('Theo'), wait: 3000 }]);
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  await cleanup();
}
