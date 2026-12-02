// One-off probe: start the mock, open the map headless, run a step, print map state.
//   node dev/probe.mjs <scenario> <width> <height> [rider-to-tap]
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const [scenario = 'full', w = '1440', h = '900', rider] = process.argv.slice(2);
const PORT = 8890 + Math.floor(Math.random() * 100);
const mock = spawn(process.execPath, [join(here, 'mock-server.mjs')], { env: { ...process.env, PORT: String(PORT), MOCK_SCENARIO: scenario }, stdio: ['ignore', 'pipe', 'inherit'] });
let browser;
try {
  await new Promise((r) => mock.stdout.on('data', (d) => String(d).includes('mock Corduroy') && r()));
  browser = await chromium.launch({ headless: true, args: process.env.PROBE_GPU ? ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: +w, height: +h } });
  page.on('console', (m) => { if (!m.text().includes('GPU stall')) console.log('console:', m.type(), m.text()); });
  page.on('requestfailed', (r) => console.log('failed', r.url()));
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForSelector(process.env.PROBE_WAIT || '.rdot');
  await page.waitForFunction(() => window.corduroyMap.getZoom() > 10, null, { polling: 500, timeout: 60000 });
  console.log('fitted');
  await page.waitForTimeout(2500);
  const st = () => page.evaluate(() => { const m = window.corduroyMap; return { zoom: m.getZoom().toFixed(2), center: m.getCenter(), pitch: m.getPitch().toFixed(0), elev: m.getCenterElevation?.(), clamp: m.getCenterClampedToGround?.(), q: m.queryTerrainElevation(m.getCenter()), camAlt: m.transform.getCameraAltitude?.(), dem: m.terrain ? Object.values(m.terrain.tileManager.tileManager._inViewTiles._tiles).map((x) => x.state + (x.dem ? '+' : '-')).join(' ') : null, hs: m.style.tileManagers ? Object.keys(m.style.tileManagers).join() : Object.keys(m.style).filter(k=>/ource|ile/.test(k)).join() }; });
  console.log('before', JSON.stringify(await st()));
  if (rider) {
    if (rider.startsWith('js:')) await page.evaluate(rider.slice(3));
    else await page.locator('.chip', { hasText: rider }).first().click();
    await page.waitForTimeout(9000);
    console.log('loaded', await page.evaluate(() => window.corduroyMap.areTilesLoaded()));
    console.log('after', JSON.stringify(await st()));
    console.log('marker', await page.evaluate(() => [...document.querySelectorAll('.rdot.is-selected')].map((e) => e.getBoundingClientRect().toJSON())));
  }
  const out = process.env.PROBE_OUT || join(tmpdir(), 'corduroy-probe.png');
  await page.screenshot({ path: out });
  console.log('screenshot', out);
} finally {
  await browser?.close();
  mock.kill('SIGTERM');
}
