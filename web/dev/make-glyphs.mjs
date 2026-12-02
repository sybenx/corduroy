// Builds the map label glyphs (SDF protobuf ranges) from the bundled Inter
// font, so the map needs no font server. Output: public/glyphs/<stack>/<range>.pbf
// Run once after changing fonts: npm run glyphs
// Renders with @mapbox/tiny-sdf inside headless Chromium (Playwright).
import { chromium } from 'playwright';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const out = join(root, 'public', 'glyphs');

const STACKS = [
  { name: 'inter-500', weight: 500, file: 'inter-latin-ext-500-normal.woff2', file2: 'inter-latin-500-normal.woff2' },
  { name: 'inter-700', weight: 700, file: 'inter-latin-ext-700-normal.woff2', file2: 'inter-latin-700-normal.woff2' },
];
const RANGES = [0, 256, 8192];

const tinySdfSrc = readFileSync(join(root, 'node_modules/@mapbox/tiny-sdf/index.js'), 'utf8')
  .replace(/export default class TinySDF/, 'window.TinySDF = class TinySDF');

// ---- minimal protobuf writer
function varint(n, arr) {
  n = n >>> 0;
  while (n > 127) { arr.push((n & 127) | 128); n >>>= 7; }
  arr.push(n);
}
const zig = (n) => ((n << 1) ^ (n >> 31)) >>> 0;
function field(no, type, arr) { varint((no << 3) | type, arr); }
function bytesField(no, bytes, arr) { field(no, 2, arr); varint(bytes.length, arr); for (const b of bytes) arr.push(b); }
function strField(no, s, arr) { bytesField(no, [...Buffer.from(s, 'utf8')], arr); }
function intField(no, v, arr) { field(no, 0, arr); varint(v, arr); }

function encodeGlyph(g) {
  const a = [];
  intField(1, g.id, a);
  if (g.bitmap && g.bitmap.length) bytesField(2, g.bitmap, a);
  intField(3, g.width, a);
  intField(4, g.height, a);
  intField(5, zig(g.left), a);
  intField(6, zig(g.top), a);
  intField(7, g.advance, a);
  return a;
}
function encodeRange(stack, start, glyphs) {
  const fs = [];
  strField(1, stack, fs);
  strField(2, `${start}-${start + 255}`, fs);
  for (const g of glyphs) bytesField(3, encodeGlyph(g), fs);
  const top = [];
  bytesField(1, fs, top);
  return Buffer.from(top);
}

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.setContent('<html><body></body></html>');
  await page.addScriptTag({ content: tinySdfSrc });
  for (const s of STACKS) {
    for (const f of [s.file, s.file2]) {
      const b64 = readFileSync(join(root, 'node_modules/@fontsource/inter/files', f)).toString('base64');
      await page.evaluate(async ({ b64, weight }) => {
        const ff = new FontFace('InterGlyphs', `url(data:font/woff2;base64,${b64})`, { weight: String(weight) });
        await ff.load();
        document.fonts.add(ff);
      }, { b64, weight: s.weight });
    }
    for (const start of RANGES) {
      const glyphs = await page.evaluate(({ start, weight }) => {
        const sdf = new window.TinySDF({ fontSize: 24, buffer: 3, radius: 8, cutoff: 0.25, fontFamily: 'InterGlyphs', fontWeight: String(weight) });
        const res = [];
        for (let id = start; id < start + 256; id++) {
          if (id < 32 || (id > 126 && id < 160)) continue;
          if (id >= 384 && id < 8192) continue; // Inter's Latin Extended-A only
          if (id >= 8192 && ![8211, 8212, 8216, 8217, 8220, 8221, 8226, 8230, 8242, 8243].includes(id)) continue;
          const ch = String.fromCharCode(id);
          const c = sdf.draw(ch);
          if (id !== 32 && id !== 160 && c.glyphWidth === 0) continue; // not in font
          const empty = c.glyphWidth === 0 || c.glyphHeight === 0;
          res.push({
            id,
            bitmap: empty ? [] : Array.from(c.data),
            width: empty ? 0 : c.glyphWidth,
            height: empty ? 0 : c.glyphHeight,
            left: Math.round(c.glyphLeft),
            top: Math.round(c.glyphTop - 27),
            advance: Math.round(c.glyphAdvance),
          });
        }
        return res;
      }, { start, weight: s.weight });
      const dir = join(out, s.name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${start}-${start + 255}.pbf`), encodeRange(s.name, start, glyphs));
      console.log(s.name, start, glyphs.length, 'glyphs');
    }
  }
} finally {
  await browser.close();
}
