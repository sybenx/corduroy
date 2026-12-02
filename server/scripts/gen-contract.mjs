// Copies schema/openapi.yaml into src/generated/openapi.json so the server
// (and its Docker build, whose context is server/) validates against the
// contract itself. Run with `npm run gen` after the contract changes.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const here = dirname(fileURLToPath(import.meta.url));
// Optional argument: another copy of the contract (e.g. main's, before a merge).
const src = process.argv[2] ?? join(here, '..', '..', 'schema', 'openapi.yaml');
const out = join(here, '..', 'src', 'generated', 'openapi.json');
mkdirSync(dirname(out), { recursive: true });
const doc = parse(readFileSync(src, 'utf8'));
writeFileSync(out, JSON.stringify(doc, null, 2) + '\n');
console.log(`wrote ${out} (contract ${doc.info.version})`);
