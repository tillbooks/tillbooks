// The gate's preflight (scripts/lib/gate-preflight.mjs, scripts/run-node-tests.mjs; owner decision, 21.12.2026): the
// quick convention and seam guards run first and stop a red run in minutes; the rest then runs without them. This
// file PINS the set so it cannot silently shrink: removing an entry means editing the list here too, on purpose.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PREFLIGHT_EXCLUDE,
  PREFLIGHT_NODE,
  changedSince,
  preflightBase,
  preflightEnabled,
  splitPreflight,
  studioAuditFiles,
  studioPreflightPlan,
} from '../../scripts/lib/gate-preflight.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const RUNNER = join(ROOT, 'scripts', 'run-node-tests.mjs');

/** The suite as the runner collects it: test/*.test.mjs and test/<dir>/*.test.mjs. */
function suite() {
  const files = [];
  for (const entry of readdirSync(join(ROOT, 'test'), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.test.mjs')) files.push(`test/${entry.name}`);
    else if (entry.isDirectory()) for (const n of readdirSync(join(ROOT, 'test', entry.name))) if (n.endsWith('.test.mjs')) files.push(`test/${entry.name}/${n}`);
  }
  return files.sort();
}

test('the pinned preflight set: these folders and files, nothing excluded silently', () => {
  assert.deepEqual(PREFLIGHT_NODE, [
    'test/style/',
    'test/specs/',
    'test/planning/',
    'test/scripts/',
    'test/api/registry.test.mjs',
    'test/api/parity.test.mjs',
    'test/api/preview-digest.test.mjs',
    'test/attention/verb-labels.test.mjs',
    'test/customization/entity-registry.test.mjs',
    'test/guidance/help-entries.test.mjs',
    'test/guidance/registry-shape.test.mjs',
    'test/guidance/studio-catalogue-completeness.test.mjs',
    'test/guidance/studio-corpus-drift.test.mjs',
  ]);
  assert.deepEqual(PREFLIGHT_EXCLUDE, ['test/style/result-payload-is-declared.test.mjs', 'test/style/studio-call-is-overloaded.test.mjs'], 'only files measured too slow for it');
  for (const entry of PREFLIGHT_NODE) assert.ok(existsSync(join(ROOT, entry)), `${entry} exists`);
  for (const entry of PREFLIGHT_EXCLUDE) assert.ok(existsSync(join(ROOT, entry)), `${entry} exists (drop it from the exclusions when it is gone)`);
  const { preflight, rest } = splitPreflight(suite());
  assert.ok(preflight.length >= 60, `the preflight runs ${preflight.length} files; it may grow, it must not shrink below 60`);
  assert.ok(rest.length > 1000, 'and the rest is the bulk of the suite');
  assert.equal(preflight.length + rest.length, suite().length, 'every file runs exactly once');
  assert.ok(!preflight.some((f) => rest.includes(f)));
});

test('splitPreflight: folder entries take that folder only (not a subfolder); excluded files and other files go to the rest, order kept', () => {
  const files = ['test/z.test.mjs', 'test/style/b.test.mjs', 'test/style/fixtures/c.test.mjs', 'test/api/registry.test.mjs', 'test/style/a.test.mjs', PREFLIGHT_EXCLUDE[0]];
  assert.deepEqual(splitPreflight(files), {
    preflight: ['test/style/b.test.mjs', 'test/api/registry.test.mjs', 'test/style/a.test.mjs'],
    rest: ['test/z.test.mjs', 'test/style/fixtures/c.test.mjs', PREFLIGHT_EXCLUDE[0]],
  });
});

test('the Studio audit tests: the conventions, the lint and vocabulary tests, the icon and locale guards', () => {
  const audit = studioAuditFiles(join(ROOT, 'app'));
  for (const f of [
    'src/loading-state-convention.test.ts',
    'src/popup-in-view-convention.test.ts',
    'src/refusal-rendering-convention.test.ts',
    'src/button-row-height-convention.test.ts',
    'src/floating-overlay-convention.test.ts',
    'src/components/states/EmptyState.lint.test.ts',
    'src/surfaces/Periods/audit-vocabulary.test.ts',
    'src/surfaces/Reports/source-vocabulary.test.ts',
    'src/lib/book-zone-guard.test.ts',
    'src/app/nav-icons-unique.test.ts',
    'src/i18n/i18n.test.tsx',
  ]) {
    assert.ok(audit.includes(f), `${f} is in the Studio preflight`);
  }
  assert.deepEqual(audit, [...audit].sort());
});

test('studioPreflightPlan: the changed app/src files for vitest related, relative to app/; the audit always', () => {
  const plan = studioPreflightPlan(['src/core/x.ts', 'app/src/a/B.tsx', 'app/src/a/B.tsx', 'app/vite.config.ts', 'app/src/x.css', 'docs/a.md'], ['src/q.test.ts']);
  assert.deepEqual(plan, { related: ['src/a/B.tsx', 'src/x.css'], audit: ['src/q.test.ts'] });
  assert.deepEqual(studioPreflightPlan([], ['src/q.test.ts']).related, []);
});

test('preflightBase: the merge base with origin/develop, a set base, or none when it is HEAD itself', () => {
  const git = (/** @type {Record<string, string | null>} */ a) => (/** @type {string[]} */ args) => a[args.join(' ')] ?? null;
  assert.equal(preflightBase(git({ 'rev-parse HEAD': 'h', 'merge-base HEAD origin/develop': 'b' }), {}), 'b');
  assert.equal(preflightBase(git({ 'rev-parse HEAD': 'h', 'merge-base HEAD origin/develop': 'h' }), {}), null, 'gating the develop tip: nothing changed');
  assert.equal(preflightBase(git({ 'rev-parse HEAD': 'h', 'rev-parse --verify -q x^{commit}': 'c' }), { TILL_GATE_PREFLIGHT_BASE: 'x' }), 'c');
  assert.equal(preflightBase(git({ 'rev-parse HEAD': 'h' }), {}), null);
  const changed = changedSince(git({ 'diff --name-only --no-renames b': 'app/src/a.ts\nsrc/b.ts', 'ls-files --others --exclude-standard': 'app/src/new.tsx\nsrc/b.ts' }), 'b');
  assert.deepEqual(changed, ['app/src/a.ts', 'app/src/new.tsx', 'src/b.ts']);
});

test('the setting: on by default, 0 turns it off', () => {
  assert.equal(preflightEnabled({}), true);
  assert.equal(preflightEnabled({ TILL_GATE_PREFLIGHT: '0' }), false);
});

// ---- End to end: a whole-suite run in a throwaway folder (no git, so no resume). ---------------------------------

function withSuite(preflightSource, body) {
  const dir = mkdtempSync(join(tmpdir(), 'till-preflight-'));
  const log = join(dir, 'ran');
  try {
    mkdirSync(join(dir, 'test', 'style'), { recursive: true });
    mkdirSync(join(dir, 'test', 'zeta'));
    writeFileSync(join(dir, 'test', 'style', 'guard.test.mjs'), `import test from 'node:test';\nimport { appendFileSync } from 'node:fs';\ntest('guard', () => { appendFileSync(${JSON.stringify(log)}, 'g'); ${preflightSource} });\n`);
    writeFileSync(join(dir, 'test', 'zeta', 'long.test.mjs'), `import test from 'node:test';\nimport { appendFileSync } from 'node:fs';\ntest('long', () => { appendFileSync(${JSON.stringify(log)}, 'l'); });\n`);
    const run = (extra = {}) => {
      // The settings of the run these tests are part of do not reach the small run: the cloud gate sets
      // TILL_GATE_PREFLIGHT=0 for its own (red night of 23.12.2026).
      /** @type {Record<string, string | undefined>} */
      const outer = { ...process.env };
      for (const key of Object.keys(outer)) if (key === 'NODE_TEST_CONTEXT' || /^TILL_(?:GATE|TEST|IN_GATE)/.test(key)) delete outer[key];
      const env = { ...outer, TILL_TEST_CONCURRENCY: '2', ...extra };
      return spawnSync(process.execPath, [RUNNER], { cwd: dir, encoding: 'utf8', env, timeout: 60_000 });
    };
    return body({ run, ran: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a red preflight stops a whole-suite run before the rest; TILL_GATE_PREFLIGHT=0 runs everything in one pass', () => {
  withSuite(`throw new Error('a convention is broken');`, ({ run, ran }) => {
    const r = run();
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(ran(), 'g', 'the rest never ran');
    assert.match(r.stderr, /PREFLIGHT red after \d+s: the rest of the suite does not run/);
  });
  withSuite(`throw new Error('a convention is broken');`, ({ run, ran }) => {
    const r = run({ TILL_GATE_PREFLIGHT: '0' });
    assert.equal(r.status, 1);
    assert.equal([...ran()].sort().join(''), 'gl');
  });
});

test('a green preflight goes on to the rest, and no file runs twice', () => {
  withSuite('', ({ run, ran }) => {
    const r = run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(ran(), 'gl');
    assert.match(r.stderr, /PREFLIGHT ok \(1 file\(s\), \d+s\)/);
  });
});
