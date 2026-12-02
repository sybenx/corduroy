// Renders the home-screen icons (public/icons/*.png) from one drawing.
//   node dev/make-icons.mjs
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', 'public', 'icons');
mkdirSync(out, { recursive: true });

// Full-bleed square: iOS and Android round the corners themselves. The
// mountain sits inside the middle 70% so maskable crops keep it whole.
const svg = (size) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 100 100">
<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#27303e"/><stop offset="1" stop-color="#161b23"/></linearGradient></defs>
<rect width="100" height="100" fill="url(#g)"/>
<path d="M17 70 L44 31 L56 47 L65 36 L84 70Z" fill="#fff"/>
<g stroke="#161b23" stroke-width="2.2" opacity=".28"><path d="M29 70 L46 46"/><path d="M38 70 L50 52"/><path d="M47 70 L56 57"/><path d="M56 70 L62 62"/></g>
<circle cx="50" cy="74" r="0" fill="none"/>
<path d="M44 31 L48 37 L45.5 36.5 L44 35 L41.5 38Z M65 36 L68.5 41 L66 40.5 L65 39.5 L62.5 41.5Z" fill="#c9d6e8"/>
</svg>`;

const sizes = { 'icon-192.png': 192, 'icon-512.png': 512, 'apple-touch-icon.png': 180 };
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const [name, size] of Object.entries(sizes)) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<html><body style="margin:0">${svg(size)}</body></html>`);
    await page.screenshot({ path: join(out, name), clip: { x: 0, y: 0, width: size, height: size } });
    console.log('wrote', name);
  }
} finally {
  await browser.close();
}
