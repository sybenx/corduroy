// Writes src/tokens.css (CSS custom properties) from the design system's
// tokens.json. Usage: node dev/make-tokens.mjs <path/to/tokens.json>
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = process.argv[2];
if (!src) { console.error('usage: node dev/make-tokens.mjs <tokens.json>'); process.exit(1); }
const t = JSON.parse(readFileSync(src, 'utf8'));
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'tokens.css');

const lines = [];
const group = (title, list, prefix = '') => {
  lines.push(`  /* ${title} */`);
  for (const x of list) lines.push(`  --${prefix}${x.name}: ${x.value};`);
};
group('color', t.color.tokens);
group('space', t.spacing.tokens);
group('radius', t.radius.tokens);
group('shadow', t.shadow.tokens);
group('size', t.size.tokens);
lines.push('  /* type */');
for (const [k, v] of Object.entries(t.type.families)) lines.push(`  --font-${k}: ${v};`);
for (const g of t.type.groups) {
  for (const s of g.styles) {
    lines.push(`  --fs-${s.name}: ${s.fontSize};`);
    lines.push(`  --lh-${s.name}: ${s.lineHeight};`);
    lines.push(`  --fw-${s.name}: ${s.fontWeight};`);
    if (s.letterSpacing) lines.push(`  --ls-${s.name}: ${s.letterSpacing};`);
  }
}

writeFileSync(out, `/* Design tokens for Hesh, made by dev/make-tokens.mjs from the design
   system's tokens.json (${t.name} v${t.version}). Edit the tokens, not this file. */
:root {
${lines.join('\n')}
}
`);
console.log('wrote', out);
