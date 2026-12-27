/**
 * US-A05.16, step 1: ONE predicate says which methods tax by a flat rate. A bare comparison with the method value elsewhere reads a new
 * value as «not Saldo» (input tax deductible), so it is refused here, in the engine and in the Studio.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

import { cleanGitEnv } from '../../lib/git-env.mjs';
import { FLAT_RATE_METHODS, taxedByFlatRate } from '../../../dist/core/vat/flatRate.js';

const ROOT = new URL('../../../', import.meta.url).pathname;
/** Comparisons with another value of the same spelling: how a credit of a taken-over invoice reports its VAT (`VAT_REPORTED`). */
const ANOTHER_VALUE = { 'src/core/sales/takenOverCredit.ts': /\bhow [!=]==? 'saldo'/g, 'src/core/vat/measuredBack.ts': /\bhow [!=]==? 'saldo'/g };
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const BARE = /[!=]==?\s*(['"`])(saldo|pauschal)\1|(['"`])(saldo|pauschal)\3\s*[!=]==?|case\s+(['"`])(saldo|pauschal)\5/g;
const bareIn = (file, text) => [...code(text).replace(ANOTHER_VALUE[file] ?? /(?!)/g, '').matchAll(BARE)].map((m) => `${file}: ${m[0]}`);

test('the predicate: Saldo and Pauschal, nothing else', () => {
  assert.deepEqual([...FLAT_RATE_METHODS], ['saldo', 'pauschal']);
  for (const [method, flat] of [['saldo', true], ['pauschal', true], ['effektiv', false], ['none', false], ['', false], [null, false], [undefined, false], ['SALDO', false]]) assert.equal(taxedByFlatRate(method), flat, String(method));
});

test('guard: no bare comparison with the method value outside the predicate, engine and Studio', () => {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'app/src'], { cwd: ROOT, encoding: 'utf8', env: cleanGitEnv() })
    .split('\n')
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && f !== 'src/core/vat/flatRate.ts');
  assert.ok(files.length > 500, `${files.length} files read`);
  assert.deepEqual(files.flatMap((f) => bareIn(f, readFileSync(ROOT + f, 'utf8'))), []);
  const asking = files.filter((f) => /\btaxedByFlatRate\(/.test(readFileSync(ROOT + f, 'utf8')));
  assert.ok(asking.length >= 33, `${asking.length} files ask the predicate`);
});

test('the guard sees each way to write the comparison', () => {
  for (const line of ["if (method === 'saldo') x();", 'a !== "saldo"', "'saldo' === m", "m == 'pauschal'", "switch (m) { case 'saldo': }"]) assert.equal(bareIn('x.ts', line).length, 1, line);
  for (const line of ["// method === 'saldo'", "const METHODS = ['effektiv', 'saldo'];", "taxedByFlatRate(method)"]) assert.equal(bareIn('x.ts', line).length, 0, line);
  assert.equal(bareIn('src/core/sales/takenOverCredit.ts', "how === 'saldo' && method === 'saldo'").length, 1);
});
