// D322 (owner, 22.12.2026): land first, gate after, in the cloud. The real hook in throwaway repositories: what the
// background job does with last night's receipt when develop has moved on. Offline; every name and date is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEMP_REPO_GIT, cleanGitEnv } from '../lib/git-env.mjs';
import { buildReceipt, receiptBranchRef } from '../../scripts/lib/cloud-receipt.mjs';
import { writeReceiptCommit } from '../../scripts/lib/receipt-git.mjs';

const HOOK = fileURLToPath(new URL('../../scripts/pre-push-gate.mjs', import.meta.url));

/** @param {import('node:test').TestContext} t */
function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-land-first-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Stand-ins in front of PATH: no notification pops up, and an npm call (a suite run here) leaves a trace.
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const npmRan = join(dir, 'npm-ran');
  for (const [name, body] of [['osascript', 'exit 0'], ['npm', `touch "${npmRan}"; exit 1`]]) {
    writeFileSync(join(bin, name ?? ''), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name ?? ''), 0o755);
  }
  /** @type {Record<string, string>} */
  const cleared = {};
  for (const key of Object.keys(process.env)) if (key.startsWith('TILL_GATE_')) cleared[key] = '';
  const base = { ...TEMP_REPO_GIT, ...cleared, PATH: `${bin}:${process.env.PATH ?? ''}` };
  /** @param {string} cwd @returns {import('../../scripts/lib/receipt-git.mjs').GitRun} */
  const runIn = (cwd) => (args, opts = {}) => {
    const r = spawnSync('git', args, { cwd, input: opts.input, encoding: 'utf8', env: cleanGitEnv({ ...base, ...(opts.env ?? {}) }) });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const origin = join(dir, 'origin.git');
  assert.equal(runIn(dir)(['init', '-q', '--bare', origin]).status, 0);
  const at = join(dir, 'machine');
  assert.equal(runIn(dir)(['clone', '-q', origin, at]).status, 0);
  const run = runIn(at);
  const git = (/** @type {string[]} */ ...args) => {
    const r = run(args);
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  mkdirSync(join(at, 'src'));
  // One platform-conditional suite, as the real tree has: under `fill` it must pass here before a receipt counts.
  // (The condition is joined so that this file itself is not taken for a platform-conditional suite.)
  mkdirSync(join(at, 'test'));
  writeFileSync(join(at, 'test', 'probe.test.mjs'), `if (${['process', 'platform'].join('.')}) throw new Error('probe suite red');\n`);
  const land = (/** @type {string} */ name) => {
    writeFileSync(join(at, 'src', `${name}.ts`), `export const ${name} = 1;\n`);
    git('add', '.');
    git('commit', '-q', '-m', `feat(probe): ${name}`);
    git('push', '-q', 'origin', 'HEAD:refs/heads/develop');
    return git('rev-parse', 'HEAD');
  };
  const receipt = (/** @type {string} */ commit) => {
    const tree = git('rev-parse', `${commit}^{tree}`);
    const r = buildReceipt({
      commit, tree, kinds: ['gate', 'web'], node: 'v22.0.0', host: { platform: 'probeos', cpus: 2 }, settings: {},
      startedAt: '2026-12-20T01:00:00.000Z', finishedAt: '2026-12-20T02:00:00.000Z',
      counts: { node: { tests: 3, pass: 3 }, nodeRuns: 1, studio: null },
    });
    git('push', '-q', 'origin', `${writeReceiptCommit(run, r)}:${receiptBranchRef(tree)}`);
  };
  const settle = (/** @type {Record<string, string>} */ env = {}) => {
    const r = spawnSync(process.execPath, [HOOK, '--settle'], { cwd: at, encoding: 'utf8', env: cleanGitEnv({ ...base, ...env }), timeout: 60_000 });
    return `${r.stdout}${r.stderr}`;
  };
  const green = () => run(['rev-parse', '--verify', '-q', 'refs/till/develop-green']).stdout.trim();
  return { git, land, receipt, settle, green, npmRan: () => existsSync(npmRan) };
}

/** The receipt alone decides: no platform suites here. */
const TRUST = { TILL_GATE_CLOUD_RECEIPT_GREEN: 'trust', TILL_GATE_CLOUD_RECEIPT_PLATFORM: 'any' };

test('last night\'s receipt moves develop-green to the commit it tested, not to what landed since', (t) => {
  const w = world(t);
  w.land('first');
  const night = w.land('night');
  w.receipt(night);
  const morning = w.land('morning');
  const out = w.settle(TRUST);
  assert.equal(w.green(), night, out);
  assert.notEqual(w.green(), morning);
  // The next night covers the tip.
  w.receipt(morning);
  w.settle(TRUST);
  assert.equal(w.green(), morning);
  assert.equal(w.npmRan(), false, 'no suite ran on this machine');
});

test('without a receipt that counts, nothing runs on this machine and develop-green stays', (t) => {
  const w = world(t);
  const night = w.land('night');
  const none = w.settle();
  assert.match(none, /waits for the nightly full gate in the cloud \(D322\)/);
  assert.equal(w.green(), '');
  assert.equal(w.npmRan(), false);
  // Receipt branches turned off: this machine would refuse every night, so it gates develop itself.
  w.receipt(night);
  assert.doesNotMatch(w.settle({ TILL_GATE_CLOUD_RECEIPT_BRANCH: 'ignore' }), /waits for the nightly full gate/);
  assert.equal(w.green(), '');
  assert.equal(w.npmRan(), true, 'the full gate was started here');
});

test('under the default, a receipt still needs the platform suites on this machine before develop-green moves', (t) => {
  const w = world(t);
  w.receipt(w.land('night'));
  // The local part fails (red suite, stand-in npm): not green on the receipt alone.
  const out = w.settle();
  assert.equal(w.green(), '', out);
  assert.match(out, /platform suites/);
  assert.doesNotMatch(out, /node:fs:\d/, 'the local part ran, it did not crash');
});
