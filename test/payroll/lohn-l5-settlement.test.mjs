// @ts-nocheck
// Lohn L5, paper 5: the settlement of a payroll year against figures that are not the engine's own. `settlement/cases.mjs`
// holds 331 figures worked out by hand before the engine existed, among them every finding of the critics of the design;
// `settlement/random-years.mjs` compares invented lives, month by month, with a calculation that knows no rows and no entries.
// `TILL_RANDOM_YEARS` sets how many lives a seed has. SYNTHETIC BY CONSTRUCTION.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const say = (file, ...args) =>
  new Promise((done) => execFile(process.execPath, [fileURLToPath(new URL(`./settlement/${file}`, import.meta.url)), ...args], { maxBuffer: 1 << 26 }, (error, stdout, stderr) => done({ code: error?.code ?? 0, out: stdout.trim(), stderr })));

test('the 331 figures worked out by hand are the engine’s', async () => {
  const { code, out, stderr } = await say('cases.mjs');
  assert.equal(code, 0, `${out.split('\n').filter((l) => /WRONG/.test(l)).join('\n')}${stderr}`);
  assert.match(out, /\n331 figures, 0 wrong$/);
});

const lives = Number(process.env.TILL_RANDOM_YEARS ?? 200);
test('random years: every month of every run is what the calculation by hand says', { concurrency: 2 }, async (t) => {
  await Promise.all(['11', '12'].map((seed) => t.test(`seed ${seed}`, async () => {
    const { out, stderr } = await say('random-years.mjs', seed, String(lives));
    assert.match(out, /^\{.*\} no difference$/, `${out}${stderr}`);
    const seen = JSON.parse(out.slice(0, out.lastIndexOf('}') + 1));
    // The run proves nothing where the lives hold none of what it is about.
    for (const what of ['refunds', 'corrections', 'provider', 'twoJobs', 'dateChanges', 'asked', 'choiceChanged', 'latePay']) assert.ok(seen[what] > 0, what);
  })));
});
