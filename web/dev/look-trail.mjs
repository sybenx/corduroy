// Phone screenshots of a real resort in the Trail map look (arrows down the
// runs and up the lifts), the default view from the base up the mountain,
// and the view from a spot on the mountain (a faked browser location).
// Read-only proxy: only GETs reach the server.
//   npm run build && node dev/look-trail.mjs https://your.server [out-dir] ["Resort name"] [lon,lat ...]
// Each lon,lat (default: none) gets a screenshot opened from there.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const [server, outArg, resortName = 'Vail', ...spotArgs] = process.argv.slice(2);
if (!server) { console.error('usage: node dev/look-trail.mjs https://server [out-dir] ["Resort"] [lon,lat ...]'); process.exit(2); }
const OUT = resolve(outArg ?? join(here, '..', 'docs', 'screenshots', 'trail'));
mkdirSync(OUT, { recursive: true });
const spots = spotArgs.map((s) => s.split(',').map(Number));
const PORT = 8970 + Math.floor(Math.random() * 9);

let mock = null;
let browser = null;
const cleanup = async () => { try { await browser?.close(); } catch { /* gone */ } if (mock && mock.exitCode === null) mock.kill('SIGTERM'); };
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await cleanup(); process.exit(130); });

let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`); if (!ok) failed++; };

async function open(ctx) {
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
  return page;
}

const settle = async (page, ms = 1500) => {
  await page.waitForTimeout(1500);
  await page.waitForFunction(() => window.corduroyMap.areTilesLoaded() && !window.corduroyMap.isMoving(), null, { timeout: 90_000, polling: 500 }).catch(() => {});
  await page.waitForTimeout(ms);
};
const camera = (page) => page.evaluate(() => {
  const m = window.corduroyMap;
  const c = m.getCenter();
  return { lon: +c.lng.toFixed(5), lat: +c.lat.toFixed(5), zoom: +m.getZoom().toFixed(2), bearing: +m.getBearing().toFixed(1), pitch: +m.getPitch().toFixed(1) };
});
const facing = (page) => page.evaluate(() => {
  const k = Object.keys(localStorage).find((x) => x.startsWith('corduroy.facing.'));
  return k ? JSON.parse(localStorage.getItem(k)) : null;
});

try {
  mock = spawn(process.execPath, [join(here, 'mock-server.mjs')], { env: { ...process.env, PORT: String(PORT), MOCK_PROXY: server }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => mock.stdout.on('data', (d) => String(d).includes('mock Corduroy') && r()));
  browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const phone = { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US', timezoneId: 'America/Denver', serviceWorkers: 'block' };

  // 1. Trail map, 2D: the default view, then close in.
  {
    const ctx = await browser.newContext(phone);
    await ctx.addInitScript(() => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('corduroy.mapLook', 'flat'); localStorage.setItem('corduroy.3d', '0'); sessionStorage.setItem('seeded', '1'); } });
    const page = await open(ctx);
    await page.waitForFunction(() => Object.keys(localStorage).some((k) => k.startsWith('corduroy.facing.')), null, { timeout: 60_000 }).catch(() => {});
    await settle(page, 2500);
    const f = await facing(page);
    const cam = await camera(page);
    console.log('facing', JSON.stringify(f), 'camera', JSON.stringify(cam));
    check(!!f && Math.abs(((cam.bearing - f.bearing + 540) % 360) - 180) < 2, 'the default view faces the way the heights say');
    const counts = await page.evaluate(() => {
      const m = window.corduroyMap;
      const ids = (src, oriented) => new Set(m.querySourceFeatures(src).filter((x) => !oriented || x.properties.oriented).map((x) => x.properties.osm_id)).size;
      return { runs: ids('runs'), runsOriented: ids('runs', true), lifts: ids('lifts'), liftsOriented: ids('lifts', true), arrowsVisible: m.getLayoutProperty('runs-arrows', 'visibility'), hillshade: m.getPaintProperty('hillshade', 'hillshade-exaggeration') };
    });
    console.log('counts', JSON.stringify(counts));
    check(counts.arrowsVisible === 'visible' && counts.hillshade === 0, 'Trail map shows arrows and no shading');
    await page.screenshot({ path: join(OUT, 'trail-overview.png') });
    // Close in, three places around the front side.
    const z = cam.zoom;
    for (const [i, frac] of [[1, [0.5, 0.45]], [2, [0.3, 0.6]], [3, [0.7, 0.35]]]) {
      await page.evaluate(([fx, fy, zz]) => {
        const m = window.corduroyMap;
        const c = m.getContainer();
        const ll = m.unproject([c.clientWidth * fx, c.clientHeight * fy]);
        m.jumpTo({ center: ll, zoom: zz });
      }, [frac[0], frac[1], z + 2.2]);
      await settle(page, 1500);
      const arrows = await page.evaluate(() => window.corduroyMap.queryRenderedFeatures({ layers: ['runs-arrows', 'lifts-arrows'] }).length);
      console.log(`close-${i}`, JSON.stringify(await camera(page)), 'arrows drawn', arrows);
      if (i === 1) check(arrows > 0, 'arrows draw close in');
      await page.screenshot({ path: join(OUT, `trail-close-${i}.png`) });
      await page.evaluate(() => window.corduroyMap.jumpTo({ zoom: window.corduroyMap.getZoom() - 2.2 }));
    }
    // The map menu with the three looks.
    await page.locator('button[aria-label="Map look, offline and runs"]').click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(OUT, 'menu.png') });
    // Snow from the menu: arrows go, shading comes back.
    await page.locator('.look-snow').click();
    await page.locator('.menu-row.whole').click();
    await settle(page, 2500);
    const snow = await page.evaluate(() => ({ arrows: window.corduroyMap.getLayoutProperty('runs-arrows', 'visibility'), look: localStorage.getItem('corduroy.mapLook') }));
    check(snow.arrows === 'none' && snow.look === 'snow', 'Snow hides the arrows and is remembered');
    await page.screenshot({ path: join(OUT, 'snow-overview.png') });
    // Compass: back to north.
    await page.locator('button[aria-label="Face north"]').click();
    await settle(page, 800);
    check(Math.abs((await camera(page)).bearing) < 0.5, 'the compass turns the map to north');
    await page.screenshot({ path: join(OUT, 'snow-north.png') });
    await ctx.close();
  }

  // 2. Trail map in 3D: the default view tilts in, still from the base.
  {
    const ctx = await browser.newContext(phone);
    await ctx.addInitScript(() => { localStorage.setItem('corduroy.mapLook', 'flat'); localStorage.setItem('corduroy.3d', '1'); });
    const page = await open(ctx);
    await page.waitForFunction(() => window.corduroyMap.getTerrain() && window.corduroyMap.getPitch() > 40, null, { timeout: 90_000 }).catch(() => {});
    await settle(page, 3000);
    const cam = await camera(page);
    console.log('3d', JSON.stringify(cam));
    check(cam.pitch > 40, '3D tilts in with the Trail map');
    // Every run marked oriented should start higher than it ends, and every
    // lift lower, by MapLibre's own terrain heights (a second opinion).
    const dirs = await page.evaluate(async () => {
      const m = window.corduroyMap;
      const out = {};
      for (const src of ['runs', 'lifts']) {
        const fc = await m.getSource(src).getData();
        let ok = 0, wrong = 0, unknown = 0, unmarked = 0;
        const bad = [];
        for (const f of fc.features) {
          if (!f.properties?.oriented) { unmarked++; continue; }
          const lines = f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates;
          for (const l of lines) {
            const a = m.queryTerrainElevation(l[0]), b = m.queryTerrainElevation(l[l.length - 1]);
            if (a == null || b == null || Math.abs(a - b) < 8) { unknown++; continue; }
            const good = src === 'runs' ? a > b : b > a;
            if (good) ok++; else { wrong++; bad.push(`${f.properties.name ?? f.properties.osm_id} ${Math.round(a)}→${Math.round(b)}`); }
          }
        }
        // How many were drawn the other way in the map data.
        const rid = Object.keys(localStorage).find((k) => k.startsWith('corduroy.facing.'))?.slice('corduroy.facing.'.length);
        const pkg = await (await fetch(`/api/resorts/${rid}/package`)).json();
        const raw = await (await fetch(pkg.files[src].url)).json();
        const first = new Map(raw.features.map((x) => [x.properties.osm_id, JSON.stringify(x.geometry.type === 'LineString' ? x.geometry.coordinates[0] : x.geometry.coordinates[0]?.[0])]));
        let turned = 0;
        for (const f of fc.features) {
          if (!f.properties?.oriented) continue;
          const c = f.geometry.type === 'LineString' ? f.geometry.coordinates[0] : f.geometry.coordinates[0]?.[0];
          if (first.get(f.properties.osm_id) !== JSON.stringify(c)) turned++;
        }
        out[src] = { ok, wrong, unknown, unmarked, turned, bad: bad.slice(0, 8) };
      }
      return out;
    });
    console.log('directions', JSON.stringify(dirs));
    check(dirs.runs.ok > 100 && dirs.runs.wrong <= dirs.runs.ok * 0.02 && dirs.lifts.wrong === 0, 'runs point downhill and lifts uphill');
    await page.screenshot({ path: join(OUT, 'trail-3d.png') });
    await ctx.close();
  }

  // 3. Opened from a spot on the mountain: on you, looking up your slope.
  for (const [i, [lon, lat]] of spots.entries()) {
    const ctx = await browser.newContext({ ...phone, geolocation: { longitude: lon, latitude: lat, accuracy: 10 }, permissions: ['geolocation'] });
    await ctx.addInitScript(() => { localStorage.setItem('corduroy.mapLook', 'flat'); localStorage.setItem('corduroy.3d', '0'); });
    const page = await open(ctx);
    await page.waitForFunction(([x, y]) => {
      const c = window.corduroyMap.getCenter();
      return Math.abs(c.lng - x) < 0.01 && Math.abs(c.lat - y) < 0.01 && window.corduroyMap.getZoom() > 14.5;
    }, [lon, lat], { timeout: 30_000 }).catch(() => {});
    await settle(page, 2000);
    const cam = await camera(page);
    console.log(`spot-${i + 1}`, lon, lat, JSON.stringify(cam));
    check(cam.zoom > 14.5, `spot ${i + 1}: opens on the viewer`);
    // Mark the spot (the page has no dot for a browser location).
    await page.evaluate(([x, y]) => {
      const m = window.corduroyMap;
      const p = m.project([x, y]);
      const d = document.createElement('div');
      d.style.cssText = `position:absolute;left:${p.x - 8}px;top:${p.y - 8}px;width:16px;height:16px;border-radius:50%;background:#e11d48;border:3px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.4);z-index:5;pointer-events:none`;
      m.getContainer().appendChild(d);
    }, [lon, lat]);
    await page.screenshot({ path: join(OUT, `spot-${i + 1}.png`) });
    await ctx.close();
  }
  console.log('saved', OUT);
} catch (e) {
  console.error(e);
  failed++;
} finally {
  await cleanup();
  process.exitCode = failed ? 1 : 0;
}
