// Headless screenshots and behaviour checks of the built map against the mock.
//   npm run build && npm run shots          (all)
//   npm run shots -- replay chat            (only the named groups)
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
const ONLY = process.argv.slice(2);
const want = (g) => !ONLY.length || ONLY.includes(g);
mkdirSync(OUT, { recursive: true });

let mock = null;
let browser = null;

async function startMock(scenario, extra = {}) {
  mock = spawn(process.execPath, [join(here, 'mock-server.mjs')], {
    env: { ...process.env, PORT: String(PORT), MOCK_SCENARIO: scenario, MOCK_PING_MS: '1500', MOCK_DAY_UPDATED_MS: '4000', MOCK_LIVE_MEDIA_MS: '600000', ...extra },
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
const ok = (cond, what) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${what}`); if (!cond) process.exitCode = 1; };

/** Open a page, run fn(page, shot), close the context. */
async function session(name, ctxOpts, path, fn, { map = true, setup } = {}) {
  const ctx = await browser.newContext({ ...ctxOpts, locale: 'en-US', timezoneId: 'America/Denver' });
  if (setup) await setup(ctx);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  const shot = async (label, wait = 700) => {
    await page.waitForTimeout(wait);
    const file = join(OUT, `${name}-${label}.png`);
    await page.screenshot({ path: file });
    console.log('saved', file);
  };
  try {
    await page.goto(BASE + path, { waitUntil: 'load' });
    if (map) {
      await page.waitForSelector('.rdot', { timeout: 20_000 }).catch(() => {});
      await page.waitForTimeout(2200);
    }
    await fn(page, shot, ctx);
    if (errors.length) console.log(`[${name}] page errors:\n  ` + errors.join('\n  '));
  } finally {
    await ctx.close();
  }
}

// A rider's card takes the strip's place (redesign): close it before the next chip.
async function tapChip(page, rider) {
  const close = page.locator('.card.sheet .icon-btn[aria-label="Close"]');
  if (await close.count()) { await close.click(); await page.waitForTimeout(300); }
  await page.locator('.chip', { hasText: rider }).first().click();
}
/** Drag the timeline to a fraction of the day. */
async function dragTo(page, frac) {
  const box = await page.locator('.slider').boundingBox();
  const y = box.y + box.height * 0.62;
  await page.mouse.move(box.x + box.width - 2, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * frac, y, { steps: 8 });
  await page.mouse.up();
}

// Viewport units (vh, dvh, svh) can be 0 inside the Android app's WebView and
// collapsed every sheet there; the built CSS must not use them.
{
  const { readdirSync, readFileSync } = await import('node:fs');
  const dir = join(here, '..', 'dist', 'assets');
  const css = readdirSync(dir).filter((f) => f.endsWith('.css')).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
  const units = css.match(/[0-9.]+[ds]?v[hw]\b/g) ?? [];
  ok(units.length === 0, `no viewport units in the built CSS (${units.length})`);
}

try {
  browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  await startMock('full');

  if (want('live')) {
    await session('phone', PHONE, '/', async (page, shot) => {
      await shot('live');
      await tapChip(page, 'Theo');
      await shot('rider', 1500);
      await page.locator('.sheet-body').evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await shot('rider-day', 400);
      await tapChip(page, 'Ava');
      await shot('stale', 1500);
    });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await shot('live');
      await tapChip(page, 'Maya');
      await shot('rider', 1500);
    });
  }

  if (want('replay')) {
    await session('phone', PHONE, '/', async (page, shot) => {
      await dragTo(page, 0.55);
      ok(await page.locator('.live-btn.is-lit').count() === 1, 'LIVE lights up when looking back');
      ok(await page.locator('.riding-now').count() === 1, 'riding-now banner shows while looking back');
      const t1 = await page.locator('.tl-time b').textContent();
      await page.waitForTimeout(3000);
      ok(t1 === await page.locator('.tl-time b').textContent(), 'slider stays put until dragged');
      await shot('replay', 600);
      await page.locator('.live-btn').click();
      await page.waitForTimeout(500);
      ok(await page.locator('.live-word').count() === 1 && await page.locator('.riding-now').count() === 0, 'LIVE jumps back to now');
    });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await dragTo(page, 0.4);
      await tapChip(page, 'Theo');
      await shot('replay', 1500);
    });
  }

  if (want('days')) {
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.locator('.topbar-text').click();
      await shot('days', 500);
      await page.locator('.day-row', { hasText: 'Yesterday' }).click();
      await page.waitForSelector('.live-btn.is-lit', { timeout: 10_000 });
      await page.waitForTimeout(1500);
      ok((await page.locator('.topbar-sub').textContent()).includes('Yesterday'), 'day picker opens yesterday');
      await shot('yesterday', 800);
    });
  }

  if (want('chat')) {
    await session('phone', PHONE, '/#token=dev-token', async (page, shot) => {
      await page.locator('.ctl[aria-label^="Chat"]').click();
      await page.waitForSelector('.chat-float.open .cmsg');
      await page.locator('.composer-input').fill('Lift line is short right now');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => [...window.corduroyStore.state.messages.values()].some((m) => m.text === 'Lift line is short right now' && !m.pending && !m.failed), null, { timeout: 8000 }).then(() => ok(true, 'chat message sent and confirmed'), () => ok(false, 'chat message sent and confirmed'));
      await shot('chat', 400);
    });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await dragTo(page, 0.6);
      await page.locator('.ctl[aria-label^="Chat"]').click();
      await page.waitForSelector('.chat-float.open');
      const shown = await page.locator('.chat-float.open .cmsg:not(:has(.cmsg-photo))').count();
      ok(shown < await page.evaluate(() => window.corduroyStore.state.messages.size), 'chat in replay hides later messages');
      ok(await page.locator('.composer-join').count() === 1, 'viewers without joining are offered Join to chat');
      await shot('chat-replay', 600);
    });
  }

  if (want('media')) {
    await session('phone', PHONE, '/', async (page, shot) => {
      const pins = await page.locator('.mpin').count();
      ok(pins >= 3, `photo pins on the map (${pins})`);
      await page.locator('.mpin').first().click({ force: true });
      await page.waitForSelector('.viewer');
      const dl = await page.locator('.viewer a.vbtn', { hasText: 'Save' }).first().getAttribute('href');
      ok(!!dl && dl.includes('download=1'), 'save button uses the server URL with download=1');
      await shot('photo', 900);
    });
    await session('desktop', DESKTOP, '/#token=dev-token', async (page, shot) => {
      await page.evaluate(() => {
        const btn = [...document.querySelectorAll('.mpin')].find((b) => b.querySelector('.mpin-play'));
        btn?.click();
      });
      await page.waitForSelector('.viewer video', { timeout: 8000 }).then(() => ok(true, 'video opens in the player'), () => ok(false, 'video opens in the player'));
      const playable = await page.evaluate(() => new Promise((r) => {
        const v = document.querySelector('.viewer video');
        if (!v) return r(false);
        if (v.readyState >= 1) return r(true);
        v.addEventListener('loadedmetadata', () => r(true), { once: true });
        v.addEventListener('error', () => r(false), { once: true });
        setTimeout(() => r(v.readyState >= 1), 6000);
      }));
      ok(playable, 'video loads (ranged)');
      await shot('video', 600);
    });
  }

  if (want('join')) {
    await session('phone', PHONE, '/', async (page, shot) => {
      const pinsBefore = await page.locator('.mpin').count();
      await page.evaluate(() => window.corduroyStore.update({ panel: 'join' }));
      await page.locator('.field input').fill('wrong');
      await page.locator('.dialog .btn.primary').click();
      await page.waitForSelector('.dialog .error');
      ok(true, 'wrong code says so');
      await page.locator('.field input').fill('powder');
      await page.locator('.dialog .btn.primary').click();
      await page.waitForSelector('.palette');
      ok(await page.locator('.swatch.taken').count() >= 4, 'taken colors are greyed out');
      await page.locator('.field input').fill('Sam');
      await shot('join', 400);
      await page.locator('.dialog .btn.primary').click();
      await page.waitForSelector('.dialog-head h2:has-text("You\'re in")', { timeout: 8000 });
      ok((await page.evaluate(() => localStorage.getItem('corduroy.token')))?.startsWith('dev-token-'), 'joining stores the token');
      const more = await page.waitForFunction((n) => document.querySelectorAll('.mpin').length > n, pinsBefore, { timeout: 10_000 }).then(() => true, () => false);
      ok(more, 'joining brings in photos shared with the group, no reload');
      await shot('joined', 400);
    });
  }

  if (want('join')) {
    // Review fix 3: a token handed over after load (the Android app) also reloads the day.
    await session('phone', PHONE, '/', async (page) => {
      await dragTo(page, 0.97);
      const before = await page.locator('.mpin').count();
      const tBefore = await page.locator('.tl-time b').textContent();
      await page.evaluate(() => window.Corduroy.setToken('dev-token'));
      const more = await page.waitForFunction((n) => document.querySelectorAll('.mpin').length > n, before, { timeout: 10_000 }).then(() => true, () => false);
      ok(more, 'Corduroy.setToken after load brings in the private photos');
      ok(await page.locator('.tl-time b').textContent() === tBefore, 'the replay time stays where it was');
    });
  }

  if (want('welcome')) {
    await session('phone', PHONE, '/welcome', async (page, shot) => {
      const named = await page.evaluate(async () => [document.title, document.querySelector('h1')?.textContent, (await (await fetch('/manifest.webmanifest')).json()).short_name,
        document.querySelector('meta[name="apple-mobile-web-app-title"]')?.content ?? '', document.querySelector('a[href="/corduroy.apk"]')?.getAttribute('download')]);
      ok(JSON.stringify(named) === JSON.stringify(['Hesh Ski Tracker', 'Hesh', 'Hesh', 'Hesh', 'Hesh.apk']), 'the welcome page and manifest say Hesh; the app saves as Hesh.apk');
      await shot('welcome', 600);
    }, { map: false });
    await session('desktop', DESKTOP, '/welcome', async (page, shot) => { await shot('welcome', 600); }, { map: false });
  }

  if (want('retry')) {
    // Review fix 1: every first-load request fails once; the map still fills in.
    const failOnce = (ctx, glob, test = () => true) => {
      let n = 0;
      return ctx.route(glob, (route) => (test(route.request().url()) && n++ === 0 ? route.abort('connectionreset') : route.continue()));
    };
    await session('phone', PHONE, '/', async (page) => {
      const ready = await page.waitForFunction(() => {
        const m = window.corduroyMap;
        return document.querySelector('.topbar-title')?.textContent === 'Juniper Ridge'
          && m?.querySourceFeatures('runs').length > 0 && m?.querySourceFeatures('tracks').length > 0;
      }, null, { timeout: 30_000, polling: 500 }).then(() => true, () => false);
      ok(ready, 'first-load failures (trips, package, boundary, day, stream) retry until the map is full');
      const topUp = await page.waitForRequest((r) => /\/days\/\d{4}-\d{2}-\d{2}\?since=/.test(r.url()), { timeout: 20_000 }).catch(() => null);
      ok(!!topUp, 'top-ups run after a failed first day load');
    }, {
      map: false,
      setup: async (ctx) => {
        await failOnce(ctx, '**/api/trips');
        await failOnce(ctx, '**/api/stream*');
        await failOnce(ctx, '**/api/resorts/*/package');
        await failOnce(ctx, '**/boundary.geojson*');
        await failOnce(ctx, '**/api/trips/*/days/*', (u) => !u.includes('since='));
      },
    });
  }

  if (want('stream')) {
    // Review fix 5: a dead stream that still looks open is noticed, token or not.
    const control = (b) => fetch(BASE + '/dev/control', { method: 'POST', body: JSON.stringify(b) });
    const isStream = (r) => r.url().includes('/api/stream');
    await session('phone', PHONE, '/?silence_ms=5000', async (page) => {
      await page.waitForSelector('.pill.live', { timeout: 15_000 });
      const reopened = page.waitForRequest(isStream, { timeout: 15_000 }).then(() => true, () => false);
      await control({ freeze: true });
      ok(await reopened, 'a silent stream is reopened (viewer without a token)');
      ok(await page.waitForSelector('.pill.live', { timeout: 15_000 }).then(() => true, () => false), 'and the map is Live again');
      const setVis = (v) => page.evaluate((v) => {
        Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      }, v);
      await setVis('hidden');
      await page.waitForTimeout(21_000);
      const back = page.waitForRequest(isStream, { timeout: 2500 }).then(() => true, () => false);
      await setVis('visible');
      ok(await back, 'back after 20 s in the background: reconnects at once');
    });
  }

  if (want('sw')) {
    // Review fix 6: the saved copy wins over a hanging or failing network.
    const control = (b) => fetch(BASE + '/dev/control', { method: 'POST', body: JSON.stringify(b) });
    const mapUp = (page, ms) => page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Juniper Ridge'
      && window.corduroyMap?.querySourceFeatures('runs').length > 0, null, { timeout: ms, polling: 250 }).then(() => true, () => false);
    await session('phone', PHONE, '/', async (page, shot, ctx) => {
      await page.waitForSelector('.toast:has-text("Map saved")', { timeout: 40_000 });
      try {
        await control({ navigate_status: 502 });
        await page.reload({ waitUntil: 'load' }).catch(() => {});
        ok(await mapUp(page, 15_000), 'a 502 on page load shows the saved map, not the error');
        await control({ navigate_status: 0, slow_ms: 12_000 });
        const t0 = Date.now();
        await page.reload({ waitUntil: 'load' }).catch(() => {});
        const up = await mapUp(page, 9_000);
        ok(up, `with every request hanging, the saved copy shows within seconds (${Math.round((Date.now() - t0) / 1000)} s)`);
        await control({ slow_ms: 0 });
        await ctx.setOffline(true);
        await page.goto(BASE + '/api/trips/x/days/2026-01-01/media.zip').catch(() => {});
        const html = await page.content().catch(() => '');
        ok(!html.includes('id="map"'), 'with no signal a Save link to a file does not get the map page');
      } finally {
        await ctx.setOffline(false);
        await control({ navigate_status: 0, slow_ms: 0 });
      }
    });
  }

  if (want('offline')) {
    // Review fix 2: after one visit, "Map saved" means a reload with no signal works.
    await session('phone', PHONE, '/', async (page, shot, ctx) => {
      const saved = await page.waitForSelector('.toast:has-text("Map saved")', { timeout: 40_000 }).then(() => true, () => false);
      ok(saved, '"Map saved" shows after the first visit');
      await ctx.setOffline(true);
      await page.reload({ waitUntil: 'load' }).catch(() => {});
      const ready = await page.waitForFunction(() => {
        const m = window.corduroyMap;
        return document.querySelector('.topbar-title')?.textContent === 'Juniper Ridge' && !document.querySelector('.notice')
          && m?.querySourceFeatures('runs').length > 0 && m?.querySourceFeatures('tracks').length > 0;
      }, null, { timeout: 20_000, polling: 500 }).then(() => true, () => false);
      ok(ready, 'with no signal the reloaded map has the trip, runs and today\'s tracks');
      await page.locator('.ctl[aria-label^="Chat"]').click();
      const msgs = await page.waitForSelector('.chat-float.open .cmsg', { timeout: 5000 }).then(() => true, () => false);
      ok(msgs, 'with no signal chat shows the last messages');
      await page.keyboard.press('Escape');
      ok(await page.locator('.pill.warn', { hasText: 'Offline' }).count() === 1, 'top bar says Offline');
      await shot('offline', 500);
      await ctx.setOffline(false);
    });
  }

  if (want('live')) {
    // Token handover, top-up and reconnect, as in phase 1.
    await session('phone', PHONE, '/?x=1#token=dev-token&keep=1', async (page, shot) => {
      ok(!(await page.evaluate(() => location.hash.includes('token'))), 'token removed from the address bar');
      ok(await page.evaluate(() => location.hash === '#keep=1'), 'other fragment parts kept');
      ok((await page.evaluate(() => localStorage.getItem('corduroy.token'))) === 'dev-token', 'token stored');
      const topUp = await page.waitForRequest((r) => /\/days\/\d{4}-\d{2}-\d{2}\?since=/.test(r.url()), { timeout: 15_000 }).catch(() => null);
      ok(!!topUp, 'day topped up after day_updated');
      stopMock();
      await page.waitForSelector('.pill.warn', { timeout: 60_000 });
      await shot('reconnecting', 300);
      await startMock('full');
      await page.waitForSelector('.pill.live', { timeout: 45_000 }).then(() => ok(true, 'back to Live after the server returns'), () => ok(false, 'back to Live after the server returns'));
    });
  }

  if (want('you')) {
    // The "You" sheet: picture, name, color, who sees your photos, watch files.
    const fitFile = (body) => ({ name: 'ride.fit', mimeType: 'application/octet-stream', buffer: Buffer.concat([Buffer.from([14, 16, 0, 0, 0, 0, 0, 0]), Buffer.from('.FIT'), Buffer.from(body)]) });
    const meNow = (page) => page.evaluate(async () => (await (await fetch('/api/me', { headers: { Authorization: 'Bearer ' + localStorage.getItem('corduroy.token') } })).json()).rider);
    await session('phone', PHONE, '/#token=dev-token', async (page, shot) => {
      await page.waitForSelector('button.me', { timeout: 10_000 });
      await page.locator('button.me').click();
      await page.waitForSelector('.dialog.you');
      await shot('you', 500);

      // Picture: shows at once, then saved on the server.
      const png = await page.screenshot({ clip: { x: 40, y: 300, width: 240, height: 240 } });
      await page.locator('.you-pic input[type=file]').setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: png });
      const shownAtOnce = await page.waitForFunction(() => document.querySelector('button.me img')?.getAttribute('src')?.startsWith('blob:'), null, { timeout: 5000 }).then(() => true, () => false);
      ok(shownAtOnce, 'a new picture shows at once');
      await page.waitForFunction(() => !document.querySelector('.you-pic-actions .btn')?.textContent?.includes('Saving'), null, { timeout: 10_000 });
      ok(!!(await meNow(page)).avatar_url, 'the picture is saved for everyone');
      await shot('you-picture', 300);

      // Name: taken, then changed.
      const nameInput = page.locator('.dialog.you .field input').first();
      await nameInput.fill('Theo');
      await page.locator('.dialog.you .inline .btn').click();
      ok(await page.waitForSelector('.dialog.you .error:has-text("already has that name")', { timeout: 5000 }).then(() => true, () => false), 'a taken name says so in plain words');
      await nameInput.fill('Maya R');
      await page.locator('.dialog.you .inline .btn').click();
      // Your own chip says You (redesign); the name shows to everyone else.
      await page.waitForFunction(() => window.corduroyStore.state.riders.get(window.corduroyStore.state.me?.rider.id)?.name === 'Maya R', null, { timeout: 5000 });
      ok((await meNow(page)).name === 'Maya R', 'a new name is saved and shows in the rider list');

      // Color: taken ones greyed out; a free one works.
      ok(await page.locator('.dialog.you .swatch.taken').count() >= 4, "other riders' colors are greyed out");
      await page.locator('.dialog.you .swatch[style*="#ffc53d"]').click();
      await page.waitForFunction(() => !!document.querySelector('.dialog.you .swatch.on[style*="#ffc53d"]'), null, { timeout: 5000 }).catch(() => {});
      ok((await meNow(page)).color === '#ffc53d', 'a free color can be picked');

      // Who sees my photos.
      const before = (await meNow(page)).media_public;
      await page.locator('.dialog.you .toggle').click();
      await page.waitForTimeout(600);
      ok((await meNow(page)).media_public === !before, '"Show my photos and videos" switch saves');
      await page.locator('.dialog.you .toggle').click();
      await page.waitForTimeout(600);

      // Watch files: added, already added, nothing at a resort, not a watch file.
      const dayReload = page.waitForRequest((r) => /\/days\/\d{4}-\d{2}-\d{2}$/.test(new URL(r.url()).pathname) && !r.url().includes('since='), { timeout: 10_000 }).then(() => true, () => false);
      const fitInput = page.locator('.watch input[type=file]');
      await fitInput.setInputFiles(fitFile('a day of riding'));
      ok(await page.waitForSelector('.watch .hint:has-text("Added 6 hours of riding from your watch")', { timeout: 8000 }).then(() => true, () => false), 'a watch file: "Added 6 hours of riding from your watch"');
      ok(await dayReload, 'the day reloads after a watch file is added');
      await shot('you-watch', 300);
      await fitInput.setInputFiles(fitFile('a day of riding'));
      ok(await page.waitForSelector('.watch .hint:has-text("already added")', { timeout: 8000 }).then(() => true, () => false), 'the same file again: "That file was already added"');
      await fitInput.setInputFiles(fitFile('NORESORT'));
      ok(await page.waitForSelector('.watch .hint:has-text("Nothing in that file was at a resort")', { timeout: 8000 }).then(() => true, () => false), 'a file from elsewhere: "Nothing in that file was at a resort"');
      await fitInput.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello there, not a watch file') });
      ok(await page.waitForSelector(".watch .hint:has-text(\"isn't a watch file\")", { timeout: 8000 }).then(() => true, () => false), 'a different file: says it is not a watch file');

      // Remove the picture, and put name and color back for the other checks.
      await page.locator('.you-pic-actions .link').click();
      await page.waitForFunction(() => !document.querySelector('button.me img'), null, { timeout: 5000 }).catch(() => {});
      ok(!(await meNow(page)).avatar_url, 'the picture can be removed');
      await page.evaluate(async () => {
        await fetch('/api/me', { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('corduroy.token') }, body: JSON.stringify({ name: 'Maya', color: '#e5484d' }) });
      });

      // Your own chip in the rider list opens the sheet too.
      await page.locator('.dialog.you .dialog-head .icon-btn').click();
      await page.waitForTimeout(800);
      await page.locator('.chip', { hasText: /You|Maya/ }).first().click();
      ok(await page.waitForSelector('.dialog.you', { timeout: 5000 }).then(() => true, () => false), 'your own chip in the rider list opens "You"');
    });
    await session('desktop', DESKTOP, '/#token=dev-token', async (page, shot) => {
      await page.waitForSelector('button.me', { timeout: 10_000 });
      await page.locator('button.me').click();
      await page.waitForSelector('.dialog.you');
      await shot('you', 500);
    });
  }

  if (want('trips')) {
    // Trips build themselves (contract 0.5): the picker lists trips and their ride days.
    let tripCalls = 0;
    await session('phone', PHONE, '/', async (page, shot) => {
      const t0 = Date.now();
      while (tripCalls < 2 && Date.now() - t0 < 15_000) await page.waitForTimeout(250);
      const again = tripCalls >= 2;
      ok(again, `day_updated fetches the trip list again (${tripCalls} fetches)`);
      await page.waitForSelector('.topbar-text:not([disabled])', { timeout: 10_000 });
      await page.locator('.topbar-text').click();
      await page.waitForSelector('.popover .trip', { timeout: 5000 });
      const trips = await page.locator('.popover .trip:not(.resorts)').count();
      const juniper = await page.locator('.popover .trip', { hasText: 'Juniper Ridge' }).locator('.day-row').allTextContents();
      const cedar = await page.locator('.popover .trip', { hasText: 'Cedar Basin' }).locator('.day-row').count();
      ok(trips === 2 && juniper.some((t) => t.includes('Today')) && juniper.some((t) => t.includes('Yesterday')) && cedar === 2, `the picker lists both trips with their ride days (${trips} trips)`);
      await shot('trips', 400);
      await page.locator('.popover .trip', { hasText: 'Cedar Basin' }).locator('.day-row').first().click();
      const opened = await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Cedar Basin', null, { timeout: 15_000 }).then(() => true, () => false);
      ok(opened, 'picking a day of an older trip shows that trip');
      await page.waitForTimeout(1500);
      await shot('trip-past', 300);
      await page.locator('.live-btn').click();
      const back = await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Juniper Ridge' && !!document.querySelector('.live-word'), null, { timeout: 15_000 }).then(() => true, () => false);
      ok(back, 'LIVE goes back to the trip people are on today');
    }, { setup: (ctx) => ctx.on('request', (r) => { if (new URL(r.url()).pathname === '/api/trips') tripCalls++; }) });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await page.waitForSelector('.topbar-text:not([disabled])', { timeout: 10_000 });
      await page.locator('.topbar-text').click();
      await shot('trips', 400);
    });

    // No trips yet: a calm word, resorts to look around, save one for no signal.
    stopMock();
    await startMock('full', { MOCK_TRIPS: 'none' });
    await session('phone', PHONE, '/', async (page, shot, ctx) => {
      const empty = await page.waitForSelector('.empty-text', { timeout: 15_000 }).then(() => true, () => false);
      ok(empty && (await page.locator('.empty-text').textContent()).includes('When someone starts skiing'), 'with no trips: "Nothing yet. When someone starts skiing..."');
      ok(await page.locator('.rchip').count() === 3, 'several resorts: a picker to look around');
      await page.locator('.rchip', { hasText: 'Silver Fork' }).click();
      const shown = await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Silver Fork'
        && window.corduroyMap?.querySourceFeatures('boundary').length > 0, null, { timeout: 15_000 }).then(() => true, () => false);
      ok(shown, 'picking a resort shows its map');
      await shot('empty', 600);
      await page.locator('.save-offline').click();
      const saved = await page.waitForSelector('.save-offline.done', { timeout: 40_000 }).then(() => true, () => false);
      ok(saved, '"Save map for offline" keeps the resort');
      await shot('empty-saved', 300);
      await ctx.setOffline(true);
      await page.reload({ waitUntil: 'load' }).catch(() => {});
      const offline = await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Silver Fork'
        && !!document.querySelector('.empty-text') && window.corduroyMap?.querySourceFeatures('boundary').length > 0, null, { timeout: 20_000 }).then(() => true, () => false);
      ok(offline, 'with no signal the saved resort still shows');
      await ctx.setOffline(false);
    });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await page.waitForSelector('.empty-text', { timeout: 15_000 });
      await page.waitForTimeout(1200);
      await shot('empty', 300);
    }, { map: false });
    stopMock();
    await startMock('full', { MOCK_TRIPS: 'none', MOCK_RESORTS: '1' });
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.waitForSelector('.empty-text', { timeout: 15_000 });
      const one = await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Juniper Ridge'
        && window.corduroyMap?.querySourceFeatures('runs').length > 0, null, { timeout: 15_000 }).then(() => true, () => false);
      ok(one && await page.locator('.rchip').count() === 0, 'one resort: its map, no picker');
      await shot('empty-one', 600);
    }, { map: false });
    stopMock();
    await startMock('full');
  }

  if (want('look')) {
    // With trips around: look at another resort's map, then back to the trip.
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.waitForSelector('.topbar-text:not([disabled])', { timeout: 10_000 });
      await page.locator('.topbar-text').click();
      await page.waitForSelector('.popover .resorts .day-row', { timeout: 8000 });
      await shot('look-picker', 300);
      await page.locator('.popover .resorts .day-row', { hasText: 'Silver Fork' }).click();
      const switched = await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Silver Fork'
        && document.querySelector('.topbar-sub')?.textContent?.includes('Looking around')
        && window.corduroyMap?.querySourceFeatures('boundary').length > 0
        && window.corduroyMap?.querySourceFeatures('runs').length === 0
        && !document.querySelector('.rdot'), null, { timeout: 15_000 }).then(() => true, () => false);
      ok(switched, 'with trips present, picking a resort shows its map ("Looking around")');
      ok(await page.waitForSelector('.empty .save-offline', { timeout: 10_000 }).then(() => true, () => false), 'the resort can be saved for no signal from there');
      await shot('look', 600);
      await page.locator('.empty .btn', { hasText: 'Go live' }).click();
      const back = await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Juniper Ridge' && !!document.querySelector('.live-word')
        && window.corduroyMap?.querySourceFeatures('runs').length > 0, null, { timeout: 15_000 }).then(() => true, () => false);
      ok(back, 'Go live returns to the trip people are on');
    });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await page.waitForSelector('.topbar-text:not([disabled])', { timeout: 10_000 });
      await page.locator('.topbar-text').click();
      await page.waitForSelector('.popover .resorts .day-row', { timeout: 8000 });
      await page.locator('.popover .resorts .day-row', { hasText: 'Cedar Basin' }).click();
      await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Cedar Basin', null, { timeout: 15_000 });
      await shot('look', 1200);
    });
  }

  if (want('organizer')) {
    // Group settings for organizers; leaving; the welcome link; mobile data.
    const call = (method, path, token, body) => fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const joinAs = async (name, color, code = 'POWDER') => (await (await call('POST', '/api/join', null, { code, platform: 'web', device_id: crypto.randomUUID(), name, color })).json());
    await joinAs('Sam', '#12a594');
    await session('phone', PHONE, '/#token=dev-token', async (page, shot) => {
      await page.waitForSelector('button.me', { timeout: 10_000 });
      await page.locator('button.me').click();
      await page.locator('.dialog.you .btn', { hasText: 'Group settings' }).click();
      await page.waitForSelector('.group-sheet');
      await shot('group', 500);
      const field = (label) => page.locator('.group-sheet .field', { hasText: label });

      await field('Group name').locator('input').fill('Powder Crew');
      await field('Group name').locator('.btn').click();
      await page.waitForTimeout(600);
      ok((await (await call('GET', '/api/group')).json()).name === 'Powder Crew', 'an organizer renames the group');

      await field('Group code').locator('input').fill('fresh1');
      await field('Group code').locator('.btn').click();
      await page.waitForTimeout(600);
      ok((await call('GET', '/api/group/riders?code=FRESH1')).status === 200 && (await call('GET', '/api/me', 'dev-token')).status === 200,
        'a new code works, and phones that already joined keep working');

      const theo = page.locator('.group-sheet .list li', { hasText: 'Theo' });
      await theo.locator('.link', { hasText: 'Make organizer' }).click();
      await page.waitForFunction(() => [...document.querySelectorAll('.group-sheet .list li')].some((li) => li.textContent.includes('Theo') && li.textContent.includes('Organizer')), null, { timeout: 5000 }).catch(() => {});
      ok((await (await call('GET', '/api/group')).json()).riders.find((r) => r.name === 'Theo').organizer, 'make another rider an organizer');
      ok(await page.locator('.group-sheet .list li', { hasText: 'Maya' }).locator('.link', { hasText: 'Step down as organizer' }).count() === 1
        && await theo.locator('.link', { hasText: 'Remove as organizer' }).count() === 1, 'your own toggle reads "Step down as organizer" once there is another organizer');

      await page.locator('.group-sheet .list li', { hasText: 'Sam' }).locator('.link', { hasText: 'Remove' }).click();
      const q = await page.locator('.confirm-q').textContent();
      ok(q === 'Remove Sam and everything they recorded?', 'removing a rider asks first, in plain words');
      await shot('group-remove', 300);
      await page.locator('.btn.danger', { hasText: 'Remove' }).click();
      await page.waitForSelector('.group-sheet');
      ok(!(await (await call('GET', '/api/group')).json()).riders.some((r) => r.name === 'Sam'), 'the rider is removed');

      await page.locator('.group-sheet .list li', { hasText: 'Cedar Basin' }).filter({ hasText: 'Remove trip' }).locator('.link').click();
      ok((await page.locator('.confirm-q').textContent()).startsWith('Remove the Cedar Basin trip'), 'removing a trip asks first');
      await page.locator('.btn.danger', { hasText: 'Remove' }).click();
      await page.waitForSelector('.group-sheet');
      ok(!(await (await call('GET', '/api/trips')).json()).trips.some((t) => t.resort.name === 'Cedar Basin'), 'the trip is removed');

      const fork = page.locator('.group-sheet .field', { hasText: 'Areas' }).locator('li', { hasText: 'Silver Fork' });
      await fork.locator('.link').click();
      await page.waitForTimeout(600);
      const publicList = (await (await call('GET', '/api/resorts')).json()).resorts.map((r) => r.name);
      ok(!publicList.includes('Silver Fork') && (await fork.textContent()).includes('Hidden'), 'a hidden area is left out for people who are not organizers');
      await shot('group-hidden', 300);
    });

    // Not an organizer: no group settings. Leaving the group.
    const ben = await joinAs('Ben', '#d6409f', 'FRESH1');
    await session('phone', PHONE, '/#token=' + ben.token, async (page, shot) => {
      await page.waitForSelector('button.me', { timeout: 10_000 });
      await page.locator('button.me').click();
      await page.waitForSelector('.dialog.you');
      ok(await page.locator('.dialog.you .btn', { hasText: 'Group settings' }).count() === 0, 'riders who are not organizers see no group settings');
      await page.locator('.leave-link').click();
      await shot('leave', 300);
      await page.locator('.btn.danger', { hasText: 'Leave the group' }).click();
      const left = await page.waitForSelector('button[aria-label="More"]', { timeout: 8000 }).then(() => true, () => false);
      ok(left && !(await page.evaluate(() => localStorage.getItem('corduroy.token'))), 'leaving the group: this device is back to watching');
    });

    // The welcome page from the Join sheet.
    await session('phone', PHONE, '/', async (page) => {
      await page.evaluate(() => window.corduroyStore.update({ panel: 'join' }));
      ok((await page.locator('.get-app').getAttribute('href')) === '/welcome', 'the Join sheet links to the app page');
    });

    // Mobile data: offer the map with its size instead of saving it on its own.
    await session('phone', PHONE, '/', async (page, shot) => {
      const offer = await page.waitForSelector('.save-pill', { timeout: 15_000 }).then(() => true, () => false);
      await page.waitForTimeout(4000);
      const saved = await page.evaluate(async () => (await caches.keys()).some((k) => k.startsWith('corduroy-pkg-')));
      ok(offer && /MB\)/.test(await page.locator('.save-pill').textContent()) && !saved, 'on mobile data the map is offered with its size, not saved on its own');
      await shot('cell-offer', 300);
      await page.locator('.save-pill').click();
      const done = await page.waitForFunction(async () => !document.querySelector('.save-pill') && (await caches.keys()).some((k) => k.startsWith('corduroy-pkg-')), null, { timeout: 40_000, polling: 500 }).then(() => true, () => false);
      ok(done, 'tapping it saves the map');
    }, { setup: (ctx) => ctx.addInitScript(() => Object.defineProperty(navigator, 'connection', { value: { type: 'cellular', addEventListener() {} }, configurable: true })) });

    stopMock();
    await startMock('full');
  }

  if (want('3d')) {
    stopMock();
    await startMock('3d');
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.waitForFunction(() => window.corduroyMap.getPitch() > 40 && !window.corduroyMap.isMoving(), null, { polling: 250, timeout: 75_000 });
      await shot('3d', 2500);
    });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await page.waitForFunction(() => window.corduroyMap.getPitch() > 40 && !window.corduroyMap.isMoving(), null, { polling: 250, timeout: 75_000 });
      await shot('3d', 2500);
      await tapChip(page, 'Theo');
      await shot('3d-rider', 3000);
    });
  }

  if (want('trees')) {
    // Woods from the package's optional trees file, in the Snow look only (contract 0.7.1).
    const order = (page) => page.evaluate(() => {
      const ids = window.corduroyMap.getStyle().layers.map((l) => l.id);
      return { trees: ids.indexOf('trees'), hillshade: ids.indexOf('hillshade'), contours: ids.indexOf('contours'), runs: ids.indexOf('runs'), vis: window.corduroyMap.getLayer('trees') ? window.corduroyMap.getLayoutProperty('trees', 'visibility') : null };
    });
    stopMock();
    await startMock('3d');
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.waitForFunction(() => window.corduroyMap.getLayer('trees') && window.corduroyMap.getSource('trees'), null, { timeout: 30_000 });
      await page.locator('.ctl[title="Map"]').click();
      await page.locator('.look-snow').click();
      await page.waitForTimeout(400);
      let o = await order(page);
      ok(o.vis === 'visible' && o.hillshade < o.trees && o.trees < o.contours && o.contours < o.runs, `Snow: woods drawn above the shading, under contours and runs (${JSON.stringify(o)})`);
      await page.locator('.look-sat').click();
      await page.waitForTimeout(400);
      o = await order(page);
      ok(o.vis === 'none', 'Satellite: no woods drawn over the photos');
      await page.locator('.look-snow').click();
      await page.keyboard.press('Escape');
      await page.waitForSelector('.toast:has-text("Map saved")', { timeout: 60_000 }).catch(() => {});
      const cached = await page.evaluate(async () => {
        for (const k of await caches.keys()) if (k.startsWith('corduroy-pkg-')) {
          const reqs = await (await caches.open(k)).keys();
          if (reqs.some((r) => r.url.includes('/trees.geojson'))) return true;
        }
        return false;
      });
      ok(cached, 'Save map for no signal keeps the woods too');
    });
    stopMock();
    await startMock('full');
    // A resort with no trees file: no woods, no request for one.
    await session('phone', PHONE, '/', async (page) => {
      const misses = [];
      page.on('response', (r) => { if (r.status() === 404 && /trees/.test(r.url())) misses.push(r.url()); });
      await page.waitForSelector('.topbar-text:not([disabled])', { timeout: 15_000 });
      await page.locator('.topbar-text').click();
      await page.locator('.popover .resorts .day-row', { hasText: 'Cedar Basin' }).click();
      await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Cedar Basin' && !window.corduroyMap.getSource('trees'), null, { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(1500);
      const none = await page.evaluate(() => !window.corduroyMap.getSource('trees') && !window.corduroyMap.getLayer('trees'));
      ok(none && misses.length === 0, `no trees file: no woods and no requests for one (${misses.length})`);
    });
  }

  if (want('status')) {
    // Run and lift status shared from the resort's page (contract 0.7).
    stopMock();
    await startMock('full');
    // Read what the map was handed (querySourceFeatures can come back empty while a tile reloads).
    const feat = (page, src, name) => page.evaluate(([src, name]) => {
      const f = window.corduroyMap.getSource(src).serialize().data?.features?.find((x) => x.properties.name === name);
      return f ? f.properties : null;
    }, [src, name]);
    // Frame the marked runs and lifts: closed, groomed and on hold.
    const frameMarks = (page) => page.evaluate(() => {
        const m = window.corduroyMap;
        const names = ['Whiskey Jack', 'Long Shot', 'Little Bear', 'Lodgepole'];
        // Tracks hidden for this one picture so the runs underneath show.
        for (const id of ['tracks', 'tracks-casing', 'tracks-edge', 'tracks-edge-casing', 'tracks-future', 'tracks-tail', 'tracks-tail-casing']) if (m.getLayer(id)) m.setLayoutProperty(id, 'visibility', 'none');
        document.querySelectorAll('.maplibregl-marker').forEach((el) => { el.style.visibility = 'hidden'; });
        const pts = [...m.getSource('runs').serialize().data.features, ...m.getSource('lifts').serialize().data.features]
          .filter((f) => names.includes(f.properties.name))
          .flatMap((f) => (f.geometry.type === 'LineString' ? f.geometry.coordinates : f.geometry.coordinates.flat()));
        const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
        m.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: { top: 230, bottom: 300, left: 20, right: 100 }, duration: 0 });
      });
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.waitForFunction(() => !!window.corduroyStore.state.resortStatus, null, { timeout: 15_000 }).catch(() => {});
      await page.locator('.ctl[title="Map"]').click();
      const row = await page.locator('.map-menu .menu-open').textContent().catch(() => '');
      ok(/\d+ of \d+ runs open/.test(row ?? ''), 'the map menu says how many runs are open');
      await page.locator('.scrim.clear').click({ position: { x: 8, y: 300 } });
      // The chip can show before the map has drawn; wait for the marks.
      await page.waitForFunction(() => window.corduroyMap.getSource('runs').serialize().data?.features?.some((f) => f.properties.closed === true), null, { timeout: 30_000 }).catch(() => {});
      const wj = await feat(page, 'runs', 'Whiskey Jack');
      const kestrel = await feat(page, 'runs', 'Kestrel');
      const gondola = await feat(page, 'lifts', 'Ridge Gondola');
      const bear = await feat(page, 'lifts', 'Little Bear');
      ok(wj?.closed === true && kestrel?.groomed === true && gondola?.lstatus === 'hold' && bear?.lstatus === 'closed', 'closed runs and lifts, groomed runs and a lift on hold are marked on the map');
      await frameMarks(page);
      await shot('status-map', 2500);
      await page.locator('.ctl[title="Map"]').click();
      await page.locator('.map-menu .menu-open').click();
      await page.waitForSelector('.runs-lifts');
      const liftsText = await page.locator('.runs-lifts').textContent();
      await page.locator('.runs-lifts [role="tab"]', { hasText: 'Runs' }).click();
      const text = liftsText + await page.locator('.runs-lifts').textContent();
      ok(text.includes('Summit Platter') && text.includes('Hidden Chute') && text.includes('Front Side') && text.includes('East Ridge') && text.includes('Groomed'),
        'the list shows lifts and runs by area, groomed ones, and names not on the map');
      await shot('status-list', 400);
      await page.locator('.runs-lifts .dialog-head .icon-btn').click();
      // Someone shares a newer status: the map and chip follow.
      const stUrl = BASE + '/api/resorts/6f1c1b1e-1a2b-4c3d-8e9f-0000000000a1/status';
      const prev = await (await fetch(stUrl)).json();
      const strip = ({ osm_ids, ...x }) => x;
      await fetch(stUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer dev-token' },
        body: JSON.stringify({
          source_time: Date.now(), lifts: prev.lifts.map(strip),
          runs: prev.runs.map((r) => strip(r.name === 'Whiskey Jack' ? { ...r, open: true, groomed: true } : r)),
        }),
      });
      const updated = await page.waitForFunction(() => {
        const f = window.corduroyMap.getSource('runs').serialize().data?.features?.find((x) => x.properties.name === 'Whiskey Jack');
        return f && f.properties.closed === false;
      }, null, { timeout: 15_000 }).then(() => true, () => false);
      ok(updated, 'a newly shared status updates the map on its own');
    });
    // "Runs and lifts": the Android app's bridge when it is there, else a new tab.
    await session('phone', PHONE, '/', async (page) => {
      await page.waitForTimeout(1500);
      await page.locator('.ctl[title="Map"]').click();
      await page.locator('.map-menu .menu-open').click();
      await page.locator('.runs-lifts .btn', { hasText: "Open the resort's page" }).click();
      ok(await page.evaluate(() => window.__opened) === '6f1c1b1e-1a2b-4c3d-8e9f-0000000000a1', 'in the Android app, "Runs and lifts" asks the app to open the page');
    }, { setup: (ctx) => ctx.addInitScript(() => { window.CorduroyApp = { openStatus: (id) => { window.__opened = id; } }; }) });
    await session('desktop', DESKTOP, '/', async (page, shot, ctx) => {
      await page.waitForTimeout(1500);
      await page.locator('.ctl[title="Map"]').click();
      const popup = ctx.waitForEvent('page', { timeout: 8000 }).catch(() => null);
      await page.locator('.map-menu .menu-open').click();
      await page.locator('.runs-lifts .btn', { hasText: "Open the resort's page" }).click();
      const p = await popup;
      ok(!!p && p.url().includes('/dev/status-page'), 'elsewhere, "Runs and lifts" opens the resort page in a new tab');
      await p?.close();
      // A resort with no status page: no button, no chip.
      await page.locator('.runs-lifts .dialog-head .icon-btn').click();
      await page.locator('.topbar-text').click();
      await page.locator('.popover .resorts .day-row', { hasText: 'Cedar Basin' }).click();
      await page.waitForFunction(() => document.querySelector('.topbar-title')?.textContent === 'Cedar Basin', null, { timeout: 15_000 });
      await page.waitForTimeout(1200);
      await page.locator('.ctl[title="Map"]').click();
      ok(await page.locator('.map-menu .menu-open').count() === 0, 'no status page: no runs and lifts row');
      await page.locator('.scrim.clear').click({ position: { x: 8, y: 300 } });
      await page.locator('.empty .btn', { hasText: 'Go live' }).click();
      await page.waitForFunction(() => !!window.corduroyStore.state.resortStatus, null, { timeout: 15_000 });
      await page.locator('.ctl[title="Map"]').click();
      await page.locator('.map-menu .menu-open').click();
      await page.waitForSelector('.runs-lifts');
      await shot('status-list', 500);
    });
    // The same marks on the satellite look (the made-up area with photos).
    stopMock();
    await startMock('3d');
    await session('phone', PHONE, '/', async (page, shot) => {
      await page.waitForFunction(() => !!window.corduroyStore.state.resortStatus, null, { timeout: 30_000 });
      await page.locator('.ctl[title="Map"]').click();
      // The menu also has Hide closed runs; this is the 3D one.
      const sw = page.locator('.map-menu .menu-switch', { hasText: '3D terrain' }).locator('input[role="switch"]');
      if (await sw.count() && await sw.isChecked()) await sw.click();
      await page.locator('.look-sat').click();
      await page.locator('.scrim.clear').click({ position: { x: 8, y: 300 } });
      await page.waitForFunction(() => window.corduroyMap.getPitch() < 1 && !window.corduroyMap.isMoving(), null, { polling: 250, timeout: 60_000 });
      await frameMarks(page);
      await shot('status-map-satellite', 4000);
    });
    stopMock();
    await startMock('full');
  }

  if (want('snow')) {
    // Snow or Satellite, 3D on or off, remembered; Snow works with no signal.
    stopMock();
    await startMock('3d');
    const mapState = (page) => page.evaluate(() => {
      const m = window.corduroyMap;
      return { imagery: m.getLayoutProperty('imagery', 'visibility'), contours: m.querySourceFeatures('contours', { sourceLayer: 'contours' }).length, pitch: m.getPitch(), terrain: !!m.getTerrain() };
    });
    await session('phone', PHONE, '/', async (page, shot, ctx) => {
      await page.waitForFunction(() => window.corduroyMap.getPitch() > 40 && !window.corduroyMap.isMoving(), null, { polling: 250, timeout: 75_000 }).catch(() => {});
      await page.locator('.ctl[title="Map"]').click();
      await shot('map-menu', 400);
      await page.locator('.look-snow').click();
      await page.waitForFunction(() => window.corduroyMap.querySourceFeatures('contours', { sourceLayer: 'contours' }).length > 0, null, { timeout: 30_000, polling: 500 }).catch(() => {});
      let st = await mapState(page);
      ok(st.imagery === 'none' && st.contours > 0, `Snow: no imagery, contour lines from the terrain (${st.contours})`);
      await page.keyboard.press('Escape');
      await shot('snow-3d', 2500);
      await page.locator('.ctl[title="Map"]').click();
      await page.locator('.map-menu .toggle', { hasText: '3D terrain' }).click();
      await page.waitForFunction(() => window.corduroyMap.getPitch() < 1 && !window.corduroyMap.getTerrain(), null, { timeout: 10_000 }).catch(() => {});
      st = await mapState(page);
      ok(st.pitch < 1 && !st.terrain, '3D off: a flat map');
      await page.keyboard.press('Escape');
      await shot('snow-2d', 2000);
      await page.locator('.ctl[title="Map"]').click();
      await page.locator('.look-sat').click();
      await page.waitForTimeout(500);
      st = await mapState(page);
      ok(st.imagery === 'visible', 'Satellite: the photos are back');
      await page.locator('.look-snow').click();
      await page.keyboard.press('Escape');
      // Remembered on this device, and Snow keeps working with no signal.
      await page.waitForSelector('.toast:has-text("Map saved")', { timeout: 60_000 }).catch(() => {});
      await ctx.setOffline(true);
      await page.reload({ waitUntil: 'load' }).catch(() => {});
      const back = await page.waitForFunction(() => {
        const m = window.corduroyMap;
        return m && m.getLayer('imagery') && m.getLayoutProperty('imagery', 'visibility') === 'none' && !m.getTerrain()
          && m.querySourceFeatures('contours', { sourceLayer: 'contours' }).length > 0;
      }, null, { timeout: 45_000, polling: 500 }).then(() => true, () => false);
      ok(back, 'Snow and 3D off are remembered, and contours draw with no signal from the saved terrain');
      await ctx.setOffline(false);
    });
    await session('desktop', DESKTOP, '/', async (page, shot) => {
      await page.waitForFunction(() => window.corduroyMap.getPitch() > 40 && !window.corduroyMap.isMoving(), null, { polling: 250, timeout: 75_000 }).catch(() => {});
      await page.locator('.ctl[title="Map"]').click();
      await page.locator('.look-snow').click();
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => window.corduroyMap.querySourceFeatures('contours', { sourceLayer: 'contours' }).length > 0, null, { timeout: 30_000, polling: 500 }).catch(() => {});
      await shot('snow-3d', 2500);
    });
    // A test area with no photos opens in Snow.
    stopMock();
    await startMock('full');
    await session('phone', PHONE, '/', async (page) => {
      await page.locator('.ctl[title="Map"]').click();
      await page.waitForSelector('.look-snow.on', { timeout: 10_000 }).catch(() => {});
      ok(await page.locator('.look-sat[disabled]').count() === 1 && await page.locator('.look-snow.on').count() === 1, 'no photos in the package: Snow, Satellite unavailable');
    });
  }

  if (want('boundary')) {
    stopMock();
    await startMock('boundary-only');
    await session('phone', PHONE, '/', async (page, shot) => { await shot('boundary-only'); });
  }
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  await cleanup();
}
