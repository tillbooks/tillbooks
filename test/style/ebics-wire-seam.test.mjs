// D266: the EBICS wire ships in this package, and the SEAM stays. The core reaches the wire only at run
// time, through `src/api/host-runtime.ts` (a dynamic import behind the contract-version check), and the
// wire stands alone. Two arrows are refused here, by reading the sources:
//
//  - nothing under `src/` outside `src/ebics-wire/` imports a file of `src/ebics-wire/` statically;
//  - nothing under `src/ebics-wire/` imports anything outside it except Node's own modules.
//
// Why it matters: the wire is the only code in the engine that opens a socket to a bank. One attachment
// point means one place decides whether it loads at all (`TILL_EBICS_RUNTIME=off` loads none).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const WIRE = join(SRC, 'ebics-wire');

function tsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tsFiles(p));
    else if (entry.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** Every module specifier a file names in a static import or export, or a literal dynamic import. */
function specifiers(source) {
  const found = [];
  const patterns = [
    /\b(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) for (const m of source.matchAll(re)) found.push(m[1]);
  return found;
}

const inWire = (file) => file === WIRE || file.startsWith(WIRE + sep);

test('nothing outside src/ebics-wire imports the wire statically (the seam is the one door)', () => {
  const offenders = [];
  for (const file of tsFiles(SRC)) {
    if (inWire(file)) continue;
    for (const spec of specifiers(readFileSync(file, 'utf8'))) {
      if (!spec.startsWith('.')) continue;
      if (inWire(resolve(dirname(file), spec))) offenders.push(`${relative(SRC, file)} -> ${spec}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('the wire imports nothing but its own files and Node', () => {
  const offenders = [];
  const files = tsFiles(WIRE);
  assert.ok(files.length >= 10, 'the wire sources are where this test looks');
  for (const file of files) {
    for (const spec of specifiers(readFileSync(file, 'utf8'))) {
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('.') && inWire(resolve(dirname(file), spec))) continue;
      offenders.push(`${relative(SRC, file)} -> ${spec}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('the check bites: the specifier reader sees static, side-effect and literal dynamic imports', () => {
  const sample = [
    "import { a } from '../ebics-wire/index.js';",
    "export * from './x.js';",
    "import './side.js';",
    "const m = await import('../ebics-wire/protocol/zip.js');",
    'const n = await import(specifier);',
  ].join('\n');
  assert.deepEqual(specifiers(sample).sort(), ['../ebics-wire/index.js', '../ebics-wire/protocol/zip.js', './side.js', './x.js']);
});
