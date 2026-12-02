// Records the mock server's sample video (dev/fixtures/clip.webm): a few
// seconds of a made-up snowy slope, captured with Playwright's recorder.
//   node dev/make-clip.mjs
import { chromium } from 'playwright';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'fixtures');
const tmp = join(out, '.rec');
mkdirSync(tmp, { recursive: true });

const html = `<body style="margin:0;background:#9ec5ff"><canvas id="c" width="640" height="360"></canvas><script>
const c = document.getElementById('c').getContext('2d');
const t0 = performance.now();
function frame(now) {
  const t = (now - t0) / 1000;
  const g = c.createLinearGradient(0, 0, 0, 360); g.addColorStop(0, '#7fb2f0'); g.addColorStop(1, '#dfeaf8');
  c.fillStyle = g; c.fillRect(0, 0, 640, 360);
  c.fillStyle = '#fff'; c.beginPath(); c.moveTo(0, 230); c.lineTo(180, 110); c.lineTo(300, 190); c.lineTo(460, 80); c.lineTo(640, 220); c.lineTo(640, 360); c.lineTo(0, 360); c.fill();
  // a skier carving down
  const x = 80 + t * 120, y = 140 + t * 45 + Math.sin(t * 6) * 12;
  c.fillStyle = '#e5484d'; c.beginPath(); c.arc(x, y, 9, 0, 7); c.fill();
  c.strokeStyle = '#c9d6e8'; c.lineWidth = 3; c.beginPath();
  for (let s = 0; s < t; s += 0.05) c.lineTo(80 + s * 120, 150 + s * 45 + Math.sin(s * 6) * 12);
  c.stroke();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
</script></body>`;

const browser = await chromium.launch({ headless: true });
try {
  const ctx = await browser.newContext({ viewport: { width: 640, height: 360 }, recordVideo: { dir: tmp, size: { width: 640, height: 360 } } });
  const page = await ctx.newPage();
  await page.setContent(html);
  await page.waitForTimeout(4000);
  const video = page.video();
  await ctx.close();
  renameSync(await video.path(), join(out, 'clip.webm'));
  console.log('wrote', join(out, 'clip.webm'));
} finally {
  await browser.close();
  rmSync(tmp, { recursive: true, force: true });
}
