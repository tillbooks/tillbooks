// Unit tests for scripts/lib/push-gate.mjs, the lane rules of the pre-push gate (D136), for
// scripts/lib/gate-deps.mjs, the dependencies of the background gate's fresh worktree, plus a ratchet
// on the hook itself: the gate may get faster, it must not get weaker. No git: the dependency tests
// work on synthetic temp directories only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyCiFailure, depsIntact, installedMatchesLock, provideDeps } from '../../scripts/lib/gate-deps.mjs';
import {
  CONVENTION_DIRS,
  DEVELOP_REF,
  GATE_HEAP_MB,
  UNTESTED_LABEL,
  BACKGROUND_LABEL,
  backgroundTestEnv,
  docsOnlyFromGreen,
  fullGreenTrees,
  backgroundVerdict,
  canInheritGreen,
  lastVerdict,
  pushWarnings,
  stateLabel,
  classifyPath,
  fastPhases,
  gateHeapEnv,
  gatedUpdates,
  needlesFor,
  parsePushLines,
  areaDirs,
  developFull,
  commitsWithReceipt,
  fastKind,
  gatedByNight,
  nightRefusedBy,
  planLane,
  preemptsHolder,
  referencesAny,
  satisfiedByCache,
  selectTests,
  stricterLane,
} from '../../scripts/lib/push-gate.mjs';

const SHA = 'a'.repeat(40);
const ZERO = '0'.repeat(40);
const MAIN = 'refs/heads/main';
const STAGING = 'refs/heads/staging';

test('parsePushLines reads the four fields git writes, one update per line', () => {
  assert.deepEqual(parsePushLines(`refs/heads/develop ${SHA} refs/heads/develop ${ZERO}\n\n`), [
    { localRef: 'refs/heads/develop', localSha: SHA, remoteRef: 'refs/heads/develop', remoteSha: ZERO },
  ]);
});

test('gatedUpdates keeps protected branches and drops feature branches and deletions', () => {
  const updates = parsePushLines(
    [
      `refs/heads/develop ${SHA} refs/heads/develop ${SHA}`,
      `refs/heads/claude/x ${SHA} refs/heads/claude/x ${ZERO}`,
      `(delete) ${ZERO} refs/heads/main ${SHA}`,
      `refs/heads/staging ${SHA} refs/heads/staging ${SHA}`,
    ].join('\n'),
  );
  assert.deepEqual(
    gatedUpdates(updates).map((u) => u.remoteRef),
    ['refs/heads/develop', 'refs/heads/staging'],
  );
});

test('classifyPath: the engine is src/, bin/ and the root deps and compiler settings', () => {
  for (const path of ['src/core/ledger/post.ts', 'src/api/serve.ts', 'bin/till.mjs', 'package.json', 'package-lock.json', 'tsconfig.json']) {
    assert.equal(classifyPath(path), 'engine', path);
  }
});

test('classifyPath: Studio, website, docs and the rest', () => {
  assert.equal(classifyPath('app/src/styles/global.css'), 'app');
  assert.equal(classifyPath('app/package.json'), 'app');
  assert.equal(classifyPath('web/src/content/logbuch/the-name.md'), 'web');
  for (const path of ['docs/planning/X.md', 'docs/planning/modernisation/picker.html', 'site-docs/quickstart.mdx', 'CLAUDE.md', 'brand/DESIGN.md']) {
    assert.equal(classifyPath(path), 'docs', path);
  }
  for (const path of ['test/ledger/post.test.mjs', 'test/fixtures/notes.md', 'scripts/run-node-tests.mjs', '.githooks/pre-push', 'brand/tokens/tokens.css', '.gitignore']) {
    assert.equal(classifyPath(path), 'other', path);
  }
});

test('planLane (D322): every change lands on develop through the fast lane; promotion is full; `before` restores the old rule', () => {
  assert.equal(planLane([], DEVELOP_REF), 'none');
  assert.equal(planLane(['docs/a.md'], DEVELOP_REF), 'fast');
  assert.equal(planLane(['app/src/x.tsx', 'test/a.test.mjs', 'web/src/x.astro'], DEVELOP_REF), 'fast');
  for (const paths of [['app/src/x.tsx', 'src/core/ledger/post.ts'], ['package-lock.json']]) {
    assert.equal(planLane(paths, DEVELOP_REF), 'fast', 'land first, gate after');
    assert.equal(planLane(paths, DEVELOP_REF, { TILL_GATE_DEVELOP: 'before' }), 'full', 'the owner can have the gate first');
    assert.equal(planLane(paths, DEVELOP_REF, { TILL_GATE_DEVELOP: 'befor' }), 'full', 'a typo reads as the strict value');
    assert.equal(planLane(paths, MAIN), 'full', 'promotion of an engine change');
    assert.equal(planLane(paths, STAGING), 'full');
  }
  assert.equal(planLane(['docs/a.md'], MAIN), 'full', 'promotion always runs the full gate');
  assert.equal(planLane(['docs/a.md'], STAGING), 'full');
  assert.equal(planLane(null, DEVELOP_REF), 'full', 'an uncomputable change set is full');
  assert.equal(stricterLane('fast', 'full'), 'full');
  assert.equal(stricterLane('full', 'none'), 'full');
});

test('fastPhases: each phase runs only for what can reach it', () => {
  assert.deepEqual(fastPhases(['docs/a.md']), { node: true, appTypecheck: false, appTests: [], appAll: false, web: false });
  const studio = fastPhases(['app/src/surfaces/Journal/Journal.tsx', 'app/src/styles/global.css']);
  assert.equal(studio.appTypecheck, true);
  assert.deepEqual(studio.appTests, ['src/surfaces/Journal/Journal.tsx', 'src/styles/global.css']);
  assert.equal(studio.appAll, false);
  assert.equal(studio.node, true, 'the convention suites scan app/');
  assert.equal(fastPhases(['app/package.json']).appAll, true, 'a Studio dependency change runs every Studio test');
  const site = fastPhases(['web/src/pages/index.astro']);
  assert.equal(site.web, true);
  assert.equal(site.node, false);
  assert.equal(fastPhases(['brand/tokens/tokens.css']).web, true, 'the site reads the tokens');
});

test('needlesFor: directory prefixes, quoted segments and the file name', () => {
  const needles = needlesFor(['docs/planning/DECISIONS.md']);
  for (const needle of ['docs/', 'docs/planning/', "'docs'", '"planning"', 'DECISIONS.md']) {
    assert.ok(needles.includes(needle), needle);
  }
  assert.deepEqual(needlesFor(['CLAUDE.md']), ['CLAUDE.md']);
});

test('referencesAny: a read in code counts, the same words in a comment do not', () => {
  const prose = ['/**', ' * Money-path note (CLAUDE.md): a critic reviews this.', ' */', '// see docs/critique/a14.md', 'const x = 1;'].join('\n');
  assert.equal(referencesAny(prose, needlesFor(['CLAUDE.md'])), false);
  assert.equal(referencesAny(prose, needlesFor(['docs/critique/a14.md'])), false);
  const reads = "const spec = readFileSync(new URL('../../docs/specs/specs/A11-invoice-qr-bill.md', import.meta.url));";
  assert.equal(referencesAny(reads, needlesFor(['docs/specs/specs/A11-invoice-qr-bill.md'])), true);
  assert.equal(referencesAny("const dir = join(ROOT, 'docs', 'planning');", needlesFor(['docs/planning/X.md'])), true);
});

test('selectTests: convention suites always, the changed suites themselves, and suites that read the change', () => {
  const files = [
    'test/style/umlaut-transliteration.test.mjs',
    'test/planning/planning-doc-drift.test.mjs',
    'test/specs/spec-code-drift.test.mjs',
    'test/guidance/help-entries.test.mjs',
    'test/web/social-copy.test.mjs',
    'test/sales/invoice-fx.test.mjs',
    'test/ledger/post.test.mjs',
  ];
  /** @type {Record<string, string>} */
  const sources = {
    'test/web/social-copy.test.mjs': "const KIT = new URL('../../brand/social/PROFILES.md', import.meta.url);",
    'test/sales/invoice-fx.test.mjs': "readFileSync(new URL('../../docs/specs/specs/A11-invoice-qr-bill.md', import.meta.url));",
    'test/ledger/post.test.mjs': ' * CLAUDE.md: posting is idempotent.\nconst n = 1;',
  };
  const read = (/** @type {string} */ f) => sources[f] ?? '';

  assert.deepEqual(selectTests(['docs/planning/MASTER-PROMPT-x.md'], files, read), [
    'test/style/umlaut-transliteration.test.mjs',
    'test/planning/planning-doc-drift.test.mjs',
    'test/specs/spec-code-drift.test.mjs',
    'test/guidance/help-entries.test.mjs',
    'test/sales/invoice-fx.test.mjs', // it reads under docs/
  ]);
  const kit = selectTests(['brand/social/PROFILES.md'], files, read);
  assert.ok(kit.includes('test/web/social-copy.test.mjs'), 'a suite that reads the changed file runs');
  assert.ok(!kit.includes('test/ledger/post.test.mjs'), 'a comment mention is not a read');
  assert.ok(selectTests(['test/ledger/post.test.mjs'], files, read).includes('test/ledger/post.test.mjs'), 'a changed suite runs');
  const site = selectTests(['web/src/pages/index.astro'], files, read);
  assert.ok(site.includes('test/web/social-copy.test.mjs'));
  for (const dir of CONVENTION_DIRS) assert.ok(site.some((f) => f.startsWith(dir)), dir);
});

test('the green cache: only the full gate plus the website build stands in for the full lane', () => {
  assert.equal(satisfiedByCache('fast', new Set([fastKind(['docs/a.md'])]), ['docs/a.md']), true);
  assert.equal(satisfiedByCache('fast', new Set([fastKind(['docs/a.md'])]), ['docs/a.md', 'src/a.ts']), false, 'a pass holds for its change set');
  assert.equal(satisfiedByCache('fast', new Set(['fast']), ['docs/a.md']), false, 'a line from before D322');
  assert.equal(satisfiedByCache('fast', new Set(['gate', 'web'])), true);
  assert.equal(satisfiedByCache('fast', new Set(['gate'])), false);
  assert.equal(satisfiedByCache('full', new Set(['fast', fastKind([])])), false, 'a fast pass never stands in for the gate');
  assert.equal(satisfiedByCache('full', new Set(['gate'])), false);
  assert.equal(satisfiedByCache('full', new Set(['gate', 'web'])), true);
});

test('canInheritGreen (D245): only docs since the last green commit inherit; anything else, or unknown, gates', () => {
  assert.equal(canInheritGreen(['docs/planning/DECISIONS.md', 'docs/ux/x.md', 'README.md'], {}), true);
  assert.equal(canInheritGreen([], {}), true, 'the same tree as the green commit');
  assert.equal(canInheritGreen(['docs/a.md', 'src/ledger/post.ts'], {}), false, 'the engine always gates');
  assert.equal(canInheritGreen(['docs/a.md', 'app/src/App.tsx'], {}), false, 'the Studio gates');
  assert.equal(canInheritGreen(['docs/a.md', 'web/src/pages/index.astro'], {}), false, 'the website gates');
  assert.equal(canInheritGreen(['test/planning/planning-doc-drift.test.mjs'], {}), false, 'a test change gates');
  assert.equal(canInheritGreen(['scripts/pre-push-gate.mjs'], {}), false, 'the gate itself gates');
  assert.equal(canInheritGreen(null, {}), false, 'an unknown change set gates');
  assert.equal(canInheritGreen(['docs/a.md'], { TILL_GATE_DOCS_INHERIT: '0' }), false, 'the setting turns it off');
});

test('backgroundTestEnv (D245, D279): no limits of its own (the shared defaults apply); the pusher\'s own values pass on', () => {
  assert.deepEqual(backgroundTestEnv({}), {}, 'no forced 40-minute wall: that killed healthy full runs under load (D279)');
  assert.deepEqual(backgroundTestEnv({ TILL_TEST_IDLE_MS: '900000', TILL_TEST_WALL_MS: '' }), { TILL_TEST_IDLE_MS: '900000' });
  assert.match(readFileSync(new URL('../../scripts/pre-push-gate.mjs', import.meta.url), 'utf8'), /phase\('npm run gate', 'npm', \['run', 'gate'\], \{ env: backgroundTestEnv\(process\.env\) \}\)/, 'the blocking full gate runs with the patient test env');
  assert.equal(backgroundTestEnv({ TILL_TEST_TIMEOUT_MS: '900000' }).TILL_TEST_TIMEOUT_MS, '900000');
  const cli = readFileSync(new URL('../../scripts/pre-push-gate.mjs', import.meta.url), 'utf8');
  assert.match(cli, /const options = \{ cwd: dir, env: backgroundTestEnv\(process\.env\) \};/);
});

test('the Studio build gives its own type check the heap, without the gate around it', () => {
  // 13.12.2026: `npm run build:studio` from a plain shell died at Node's default heap on an 8 GB machine (the type
  // check needs about 2.1 GB, the default there is about 2 GB). The gate had its heap since 08.12; a build from
  // source and the runtime upgrade script had none.
  const pkg = JSON.parse(readFileSync(new URL('../../app/package.json', import.meta.url), 'utf8'));
  const heap = /--max-old-space-size=(\d+)\b[^&]*\btsc -b/.exec(pkg.scripts.build);
  assert.ok(heap, `the Studio build runs tsc with a stated heap: ${pkg.scripts.build}`);
  assert.ok(Number(heap[1]) >= 4096, 'at least 4 GB, the gate default');
});

test('the fast lane gives its phases the gate heap too, not only the full gate', () => {
  const source = readFileSync(new URL('../../scripts/pre-push-gate.mjs', import.meta.url), 'utf8');
  const phase = source.slice(source.indexOf('function phase('), source.indexOf('function phase(') + 900);
  assert.match(phase, /\.\.\.cleanEnv\(\), \.\.\.gateHeapEnv\(process\.env\), \.\.\.options\.env/, 'phase() lays the heap over every phase it starts');
});

test('gateHeapEnv: every full gate gets a heap the Studio type check fits in; the caller can set or drop it', () => {
  // 08.12.2026: a background gate went red on a heap limit in `tsc -b` with every node test green.
  assert.deepEqual(gateHeapEnv({}), { NODE_OPTIONS: `--max-old-space-size=${GATE_HEAP_MB}` });
  assert.ok(GATE_HEAP_MB > 2096, 'the default is above the Node default that ran out');
  assert.deepEqual(gateHeapEnv({ TILL_GATE_HEAP_MB: '6144' }), { NODE_OPTIONS: '--max-old-space-size=6144' }, 'the setting picks the size');
  assert.deepEqual(gateHeapEnv({ TILL_GATE_HEAP_MB: '0' }), {}, '0 leaves the Node default');
  assert.deepEqual(gateHeapEnv({ TILL_GATE_HEAP_MB: 'lots' }), { NODE_OPTIONS: `--max-old-space-size=${GATE_HEAP_MB}` }, 'a value that is no number falls back to the default');
  assert.deepEqual(gateHeapEnv({ NODE_OPTIONS: '--max-old-space-size=8192' }), {}, 'a heap the caller set wins');
  assert.deepEqual(gateHeapEnv({ NODE_OPTIONS: '--max_old_space_size=8192', TILL_GATE_HEAP_MB: '1024' }), {}, 'in either spelling');
  assert.deepEqual(gateHeapEnv({ NODE_OPTIONS: '--no-warnings' }), { NODE_OPTIONS: `--no-warnings --max-old-space-size=${GATE_HEAP_MB}` }, 'other flags are kept');
  // The one chokepoint: `npm run gate` is `--with-lock ...`, and the push and background gates both call `npm run gate`.
  const cli = readFileSync(new URL('../../scripts/pre-push-gate.mjs', import.meta.url), 'utf8');
  assert.match(cli, /const env = \{ \.\.\.cleanEnv\(\), \.\.\.gateHeapEnv\(process\.env\), TILL_IN_GATE: '1' \};\n\s+return withLock\(/, 'the locked gate command runs with the heap, and tells the node runner it is a gate (Studio preflight)');
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.match(pkg.scripts.gate, /pre-push-gate\.mjs --with-lock npm run gate:unlocked$/, 'and `npm run gate` is that command');
});

test('ratchet (D245): inheriting moves only the develop-green ref; it records no green tree', () => {
  const cli = readFileSync(new URL('../../scripts/pre-push-gate.mjs', import.meta.url), 'utf8');
  const start = cli.indexOf('function inheritGreen');
  assert.ok(start >= 0, 'inheritGreen exists');
  const body = cli.slice(start, cli.indexOf('\n}\n', start));
  assert.doesNotMatch(body, /recordTree|record\(/, 'a promotion to staging/main must still run its full gate');
  // It runs only inside the background run, which only a develop push queues.
  assert.match(cli, /if \(canInheritGreen\(since, process\.env\)\)/);
});

test('ratchet: the gate can get faster, not weaker', () => {
  const hook = readFileSync(new URL('../../.githooks/pre-push', import.meta.url), 'utf8');
  assert.match(hook, /exec node scripts\/pre-push-gate\.mjs/);

  const cli = readFileSync(new URL('../../scripts/pre-push-gate.mjs', import.meta.url), 'utf8');
  // The full lane (engine changes, staging, main, and the background run) is still the whole old gate.
  assert.match(cli, /phase\('npm run gate', 'npm', \['run', 'gate'\]/);
  assert.match(cli, /phase\('web build', 'npm', \['run', 'build', '--prefix', 'web'\]/);
  assert.match(cli, /phase\('check:aeo', 'npm', \['run', 'check:aeo', '--prefix', 'web'\]/);
  // A green record from the working tree is only trusted when it IS the commit under test.
  assert.match(cli, /if \(!workingTreeIs\(sha\)\) return false;/);

  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts['gate:unlocked'], 'npm run check && npm run gate:studio', 'the substance of the gate');
  assert.equal(pkg.scripts.gate, 'node scripts/pre-push-gate.mjs --with-lock npm run gate:unlocked');
  assert.equal(pkg.scripts.check, 'npm run typecheck && npm run check:style && npm test');
  assert.equal(pkg.scripts.postgate, 'node scripts/pre-push-gate.mjs --record gate');
});

// ---- The background gate's dependencies. On 30.09.2026 a docs-only push was recorded RED after 9s on
// `sh: tsc: command not found`, although nothing had been tested. Synthetic directories only.

/**
 * A synthetic lockfile for `label`: one ordinary package whose version, tarball and hash follow the
 * label, and one optional package for another platform, which npm leaves out of an installed tree.
 * @param {string} label @param {{ hidden?: boolean }} [options] `hidden`: npm's record of the installed
 *   tree (`node_modules/.package-lock.json`), which has no root entry and no uninstalled optional.
 */
function lockJson(label, { hidden = false } = {}) {
  const packages = {
    ...(hidden ? {} : { '': { name: 'fixture', version: '0.0.0' } }),
    'node_modules/fixture-dep': {
      version: `1.0.0-${label.replace(/[^a-z0-9]/gi, '')}`,
      resolved: `https://registry.example/fixture-dep/-/${encodeURIComponent(label)}.tgz`,
      integrity: `sha512-${Buffer.from(label).toString('base64')}`,
    },
    ...(hidden ? {} : { 'node_modules/@fixture/other-platform': { version: '1.0.0', optional: true, os: ['plan9'] } }),
  };
  return `${JSON.stringify({ name: 'fixture', version: '0.0.0', lockfileVersion: 3, requires: true, packages }, null, 2)}\n`;
}

/**
 * A synthetic checkout: a package.json, a lockfile and, optionally, an installed node_modules per dir.
 * `installedFrom` names the lockfile the installed tree was made from (default: `lock`); `record: false`
 * leaves npm's record of the installed tree out.
 * @param {string} root
 * @param {Record<string, { lock: string, installed?: boolean, installedFrom?: string, record?: boolean }>} dirs
 */
function fakeCheckout(root, dirs) {
  for (const [dir, { lock, installed, installedFrom, record = true }] of Object.entries(dirs)) {
    const at = join(root, dir);
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, 'package.json'), JSON.stringify({ name: `fixture-${dir === '.' ? 'root' : dir}`, version: '0.0.0' }));
    writeFileSync(join(at, 'package-lock.json'), lockJson(lock));
    if (installed) {
      mkdirSync(join(at, 'node_modules', '.bin'), { recursive: true });
      if (record) writeFileSync(join(at, 'node_modules', '.package-lock.json'), lockJson(installedFrom ?? lock, { hidden: true }));
    }
  }
}

function scratch() {
  const base = mkdtempSync(join(tmpdir(), 'till-gate-deps-test-'));
  return { main: join(base, 'main'), worktree: join(base, 'worktree'), done: () => rmSync(base, { recursive: true, force: true }) };
}

/** @param {string} cwd  a stand-in for `npm ci`: it installs an empty node_modules */
function fakeCi(cwd) {
  mkdirSync(join(cwd, 'node_modules', '.bin'), { recursive: true });
  return true;
}

test('provideDeps: an identical lockfile symlinks the main checkout node_modules (the fast path)', () => {
  const s = scratch();
  try {
    fakeCheckout(s.main, { '.': { lock: 'root-v1', installed: true }, app: { lock: 'app-v1', installed: true }, web: { lock: 'web-v1', installed: true } });
    fakeCheckout(s.worktree, { '.': { lock: 'root-v1' }, app: { lock: 'app-v1' }, web: { lock: 'web-v1' } });
    /** @type {string[]} */
    const installs = [];
    const result = provideDeps({ worktree: s.worktree, source: s.main, runCi: (cwd) => (installs.push(cwd), fakeCi(cwd)) });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(installs, [], 'no install when every lockfile matches');
    assert.deepEqual(result.steps.map((step) => `${step.dir}:${step.how}`), ['.:linked', 'app:linked', 'web:linked']);
    for (const dir of ['.', 'app', 'web']) {
      const modules = join(s.worktree, dir, 'node_modules');
      assert.ok(lstatSync(modules).isSymbolicLink(), `${dir}/node_modules is a link`);
      assert.equal(readlinkSync(modules), realpathSync(join(s.main, dir, 'node_modules')));
    }
    assert.equal(depsIntact(s.worktree, result.steps), true);
  } finally {
    s.done();
  }
});

test('provideDeps: a lockfile that differs from the main checkout runs npm ci in that directory only', () => {
  const s = scratch();
  try {
    fakeCheckout(s.main, { '.': { lock: 'root-v1', installed: true }, app: { lock: 'app-v1', installed: true }, web: { lock: 'web-v1', installed: true } });
    fakeCheckout(s.worktree, { '.': { lock: 'root-v1' }, app: { lock: 'app-v2, a bumped dependency' }, web: { lock: 'web-v1' } });
    /** @type {string[]} */
    const installs = [];
    const result = provideDeps({ worktree: s.worktree, source: s.main, runCi: (cwd) => (installs.push(cwd), fakeCi(cwd)) });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(installs, [join(s.worktree, 'app')]);
    assert.deepEqual(result.steps.map((step) => `${step.dir}:${step.how}`), ['.:linked', 'app:installed', 'web:linked']);
    assert.equal(lstatSync(join(s.worktree, 'app', 'node_modules')).isSymbolicLink(), false, 'a real install, not a link');
  } finally {
    s.done();
  }
});

test('provideDeps: a main checkout without node_modules, or no main checkout, means npm ci', () => {
  const s = scratch();
  try {
    fakeCheckout(s.main, { '.': { lock: 'same' } });
    fakeCheckout(s.worktree, { '.': { lock: 'same' } });
    /** @type {string[]} */
    const installs = [];
    const result = provideDeps({ worktree: s.worktree, source: s.main, dirs: ['.'], runCi: (cwd) => (installs.push(cwd), fakeCi(cwd)) });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.steps.map((step) => step.how), ['installed']);
    assert.equal(installs.length, 1);
  } finally {
    s.done();
  }
  const t = scratch();
  try {
    fakeCheckout(t.worktree, { '.': { lock: 'same' } });
    const result = provideDeps({ worktree: t.worktree, source: null, dirs: ['.'], runCi: fakeCi });
    assert.deepEqual(result.steps.map((step) => step.how), ['installed']);
  } finally {
    t.done();
  }
});

test('provideDeps: a failed npm ci is an environment error, and a link that vanishes mid-run is caught', () => {
  const s = scratch();
  try {
    fakeCheckout(s.main, { '.': { lock: 'a', installed: true } });
    fakeCheckout(s.worktree, { '.': { lock: 'b' } });
    const failed = provideDeps({ worktree: s.worktree, source: s.main, dirs: ['.'], runCi: () => false });
    assert.equal(failed.ok, false);
    assert.match(failed.error ?? '', /npm ci/);
    assert.equal(failed.cause, 'environment', 'a failure with no npm error code says nothing about the commit');
    const silent = provideDeps({ worktree: s.worktree, source: s.main, dirs: ['.'], runCi: () => true });
    assert.equal(silent.ok, false, 'an install that claims success but leaves no node_modules is not trusted');
  } finally {
    s.done();
  }
  const t = scratch();
  try {
    fakeCheckout(t.main, { '.': { lock: 'a', installed: true } });
    fakeCheckout(t.worktree, { '.': { lock: 'a' } });
    const linked = provideDeps({ worktree: t.worktree, source: t.main, dirs: ['.'], runCi: () => false });
    assert.equal(linked.ok, true, linked.error);
    // The checkout the link points into loses its node_modules while the gate runs.
    rmSync(join(t.main, 'node_modules'), { recursive: true, force: true });
    assert.equal(depsIntact(t.worktree, linked.steps), false);
  } finally {
    t.done();
  }
});

// ---- Critic LD-3 (D143 landing review): the link fast path trusts the main checkout's INSTALLED tree, not
// only its lockfile file. A main checkout that pulled a lockfile change and never ran `npm ci` would
// otherwise gate the new commit on the old tree.

test('provideDeps (LD-3): a main checkout whose installed tree is not its lockfile is not linked; npm ci runs', () => {
  const s = scratch();
  try {
    fakeCheckout(s.main, { '.': { lock: 'root-v2', installed: true, installedFrom: 'root-v1' } });
    fakeCheckout(s.worktree, { '.': { lock: 'root-v2' } });
    /** @type {string[]} */
    const installs = [];
    const result = provideDeps({ worktree: s.worktree, source: s.main, dirs: ['.'], runCi: (cwd) => (installs.push(cwd), fakeCi(cwd)) });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.steps.map((step) => step.how), ['installed'], 'a stale installed tree is never linked');
    assert.deepEqual(installs, [join(s.worktree, '.')]);
  } finally {
    s.done();
  }
  const t = scratch();
  try {
    // No record of the installed tree at all: it cannot be shown to match, so it is not linked.
    fakeCheckout(t.main, { '.': { lock: 'root-v1', installed: true, record: false } });
    fakeCheckout(t.worktree, { '.': { lock: 'root-v1' } });
    const result = provideDeps({ worktree: t.worktree, source: t.main, dirs: ['.'], runCi: fakeCi });
    assert.deepEqual(result.steps.map((step) => step.how), ['installed']);
  } finally {
    t.done();
  }
});

test('installedMatchesLock (LD-3): compares the fields npm installs by; an uninstalled optional is no mismatch', () => {
  const s = scratch();
  try {
    fakeCheckout(s.main, { '.': { lock: 'v1', installed: true } });
    assert.equal(installedMatchesLock(s.main), true, 'the other-platform optional is absent from the tree, and that is fine');
    const hidden = join(s.main, 'node_modules', '.package-lock.json');
    const record = JSON.parse(readFileSync(hidden, 'utf8'));
    record.packages['node_modules/fixture-dep'].integrity = 'sha512-tampered';
    writeFileSync(hidden, JSON.stringify(record));
    assert.equal(installedMatchesLock(s.main), false, 'another hash is another package');
    record.packages['node_modules/fixture-dep'] = JSON.parse(lockJson('v1', { hidden: true })).packages['node_modules/fixture-dep'];
    record.packages['node_modules/extraneous'] = { version: '9.9.9' };
    writeFileSync(hidden, JSON.stringify(record));
    assert.equal(installedMatchesLock(s.main), false, 'a package the lockfile does not name');
    delete record.packages['node_modules/extraneous'];
    delete record.packages['node_modules/fixture-dep'];
    writeFileSync(hidden, JSON.stringify(record));
    assert.equal(installedMatchesLock(s.main), false, 'a required package that is not installed');
    writeFileSync(hidden, 'not json');
    assert.equal(installedMatchesLock(s.main), false);
  } finally {
    s.done();
  }
});

// ---- Critic LD-1 (D143 landing review): an npm ci failure the COMMIT caused is RED, not "not tested".

test('classifyCiFailure (LD-1): EUSAGE, ETARGET and EINTEGRITY are the commit; network, disk and tooling are the environment', () => {
  for (const code of ['EUSAGE', 'ETARGET', 'EINTEGRITY']) {
    assert.equal(classifyCiFailure(`npm error code ${code}\nnpm error something`), 'commit', code);
    assert.equal(classifyCiFailure(`npm ERR! code ${code}\n`), 'commit', `${code}, npm 9 and older`);
  }
  for (const code of ['ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EACCES', 'ENOSPC', 'ENOENT', 'ENOTCACHED']) {
    assert.equal(classifyCiFailure(`npm error code ${code}\n`), 'environment', code);
  }
  assert.equal(classifyCiFailure(''), 'environment', 'no output: nothing to blame the commit for');
  assert.equal(classifyCiFailure('sh: npm: command not found'), 'environment');
  assert.equal(classifyCiFailure('a log line that merely mentions EUSAGE'), 'environment', "only npm's own error code line counts");
});

test("provideDeps (LD-1): the commit's own lockfile failing npm ci is cause \"commit\"; the same lockfile as main is not", () => {
  const s = scratch();
  try {
    fakeCheckout(s.main, { '.': { lock: 'root-v1', installed: true } });
    fakeCheckout(s.worktree, { '.': { lock: 'root-v2, out of sync' } });
    const eusage = 'npm error code EUSAGE\nnpm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.\n';
    const broken = provideDeps({ worktree: s.worktree, source: s.main, dirs: ['.'], runCi: () => ({ ok: false, output: eusage }) });
    assert.equal(broken.ok, false);
    assert.equal(broken.cause, 'commit');
    assert.match(broken.error ?? '', /install failed at this commit/);
    assert.match(broken.error ?? '', /EUSAGE/);
    const offline = provideDeps({ worktree: s.worktree, source: s.main, dirs: ['.'], runCi: () => ({ ok: false, output: 'npm error code ENOTFOUND\n' }) });
    assert.equal(offline.cause, 'environment', 'the network is not the commit');
    const fine = provideDeps({ worktree: s.worktree, source: s.main, dirs: ['.'], runCi: (cwd) => ({ ok: fakeCi(cwd), output: '' }) });
    assert.equal(fine.ok, true, fine.error);
  } finally {
    s.done();
  }
  const t = scratch();
  try {
    // The lockfile is the main checkout's own (npm ci only ran because main has no node_modules): the
    // commit did not change it, so even EUSAGE is not this commit's fault.
    fakeCheckout(t.main, { '.': { lock: 'same' } });
    fakeCheckout(t.worktree, { '.': { lock: 'same' } });
    const result = provideDeps({ worktree: t.worktree, source: t.main, dirs: ['.'], runCi: () => ({ ok: false, output: 'npm error code EUSAGE\n' }) });
    assert.equal(result.cause, 'environment');
  } finally {
    t.done();
  }
});

test('backgroundVerdict (LD-1): an install the commit broke is RED and never moves develop-green', () => {
  assert.deepEqual(backgroundVerdict({ depsOk: false, depsCause: 'commit', gateOk: false }), { state: 'red', moveGreen: false });
  assert.deepEqual(backgroundVerdict({ depsOk: false, depsCause: 'environment', gateOk: false }), { state: 'untested', moveGreen: false });
});

test('backgroundVerdict: missing dependencies are NOT TESTED, never red, and never move develop-green', () => {
  assert.deepEqual(backgroundVerdict({ depsOk: false, gateOk: false }), { state: 'untested', moveGreen: false });
  assert.deepEqual(backgroundVerdict({ depsOk: true, gateOk: false, depsIntactAfter: false }), { state: 'untested', moveGreen: false });
  assert.deepEqual(backgroundVerdict({ depsOk: true, gateOk: false, depsIntactAfter: true }), { state: 'red', moveGreen: false });
  assert.deepEqual(backgroundVerdict({ depsOk: true, gateOk: true, depsIntactAfter: true }), { state: 'green', moveGreen: true });
});

test('gate:status and the push warning say "not tested (environment)" and keep the last tested verdict', () => {
  assert.equal(UNTESTED_LABEL, 'not tested (environment)');
  assert.equal(stateLabel('untested'), UNTESTED_LABEL);
  assert.equal(stateLabel('red'), 'RED');
  assert.equal(stateLabel(undefined), 'none yet');

  const untested = { state: 'untested', subject: 'abc1234 docs: synthetic', at: '2026-09-30T08:01:19.436Z', reason: 'root: npm ci failed', log: '/tmp/x.log' };
  const lines = pushWarnings(untested).join('\n');
  assert.match(lines, /not tested \(environment\)/);
  assert.match(lines, /root: npm ci failed/);
  assert.doesNotMatch(lines, /\bRED\b/, 'an environment failure is not a red develop');

  // An environment failure must not hide a red develop that WAS tested.
  const red = { state: 'red', sha: 'b'.repeat(40), subject: 'b000000 fix: synthetic', at: '2026-09-29T10:00:00.000Z', log: '/tmp/r.log' };
  assert.deepEqual(lastVerdict(red), { state: 'red', sha: red.sha, subject: red.subject, at: red.at, log: red.log });
  assert.deepEqual(lastVerdict({ ...untested, verdict: lastVerdict(red) }), lastVerdict(red), 'carried through a later run');
  assert.equal(lastVerdict({}), undefined);
  const both = pushWarnings({ ...untested, verdict: lastVerdict(red) }).join('\n');
  assert.match(both, /not tested \(environment\)/);
  assert.match(both, /last tested verdict is RED/);

  assert.match(pushWarnings(red).join('\n'), /develop is RED/);
  assert.deepEqual(pushWarnings({ state: 'green' }), []);

  // Critic LD-2: a push that never landed (`skipped`) must not hide the red verdict it carries.
  const skipped = { state: 'skipped', subject: 'c000000 docs: synthetic', at: '2026-09-30T09:00:00.000Z', reason: 'the push never landed on origin/develop' };
  const carried = pushWarnings({ ...skipped, verdict: lastVerdict(red) }).join('\n');
  assert.match(carried, /last tested verdict for develop is RED: b000000 fix: synthetic/);
  assert.match(carried, /fix forward first\. Log: \/tmp\/r\.log/);
  const greenVerdict = { state: 'green', sha: 'c'.repeat(40), subject: 'c fix', at: skipped.at, log: '/tmp/g.log' };
  assert.deepEqual(pushWarnings({ ...skipped, verdict: greenVerdict }), [], 'a skipped push over a green verdict says nothing');
  assert.deepEqual(pushWarnings(skipped), []);
});

test('ratchet: the background gate takes dependencies from the main checkout; an untested run leaves develop-green alone', () => {
  const cli = readFileSync(new URL('../../scripts/pre-push-gate.mjs', import.meta.url), 'utf8');
  assert.match(cli, /provideDeps\(\{ worktree: dir, source: MAIN/);
  // Critic LD-1: a dependency failure goes through the verdict, so an install the commit broke is red.
  assert.match(cli, /backgroundVerdict\(\{ depsOk: false, depsCause: deps\.cause, gateOk: false \}\)/);
  const start = cli.indexOf('function markUntested');
  assert.ok(start >= 0, 'markUntested exists');
  const body = cli.slice(start, cli.indexOf('\n}\n', start));
  assert.doesNotMatch(body, /GREEN_REF|update-ref/, 'an untested run never moves develop-green');
});

test('fullGreenTrees (D279): trees with both the full gate and the website green, newest first, each once', () => {
  const cache = [
    'aaa gate 2026-12-01T00:00:00Z',
    'aaa web 2026-12-01T00:01:00Z',
    'bbb gate 2026-12-02T00:00:00Z',
    'ccc fast 2026-12-03T00:00:00Z',
    'ddd gate 2026-12-04T00:00:00Z',
    'ddd web 2026-12-04T00:01:00Z',
    'aaa fast 2026-12-05T00:00:00Z',
    '',
  ].join('\n');
  assert.deepEqual(fullGreenTrees(cache), ['aaa', 'ddd'], 'bbb lacks web, ccc only passed the fast lane');
  assert.deepEqual(fullGreenTrees(cache, 1), ['aaa']);
  assert.deepEqual(fullGreenTrees(''), []);
});

test('docsOnlyFromGreen (D279): a docs-only difference from a green tree is enough; code, unknown or no difference is not', () => {
  const docs = ['docs/planning/DECISIONS.md', 'README.md'];
  assert.deepEqual(docsOnlyFromGreen([{ tree: 't1', paths: ['src/core/ledger.ts'] }, { tree: 't2', paths: docs }], {}), { tree: 't2', paths: docs });
  assert.equal(docsOnlyFromGreen([{ tree: 't1', paths: ['docs/a.md', 'scripts/pre-push-gate.mjs'] }], {}), null, 'a script change is not docs');
  assert.equal(docsOnlyFromGreen([{ tree: 't1', paths: ['docs/a.md', 'app/src/main.tsx'] }], {}), null, 'a Studio change is not docs');
  assert.equal(docsOnlyFromGreen([{ tree: 't1', paths: null }], {}), null, 'an unknown difference is never reused');
  assert.equal(docsOnlyFromGreen([{ tree: 't1', paths: [] }], {}), null, 'the same tree is the green cache, not this rule');
  assert.equal(docsOnlyFromGreen([{ tree: 't1', paths: docs }], { TILL_GATE_DOCS_INHERIT: '0' }), null, 'the D245 switch turns it off');
});

test('the hook asks for the docs-only reuse only for a single push to develop, and runs the fast lane over the docs paths', () => {
  const cli = readFileSync(new URL('../../scripts/pre-push-gate.mjs', import.meta.url), 'utf8');
  assert.match(cli, /const onlyDevelop = updates\.length === 1 && updates\[0\]\.remoteRef === DEVELOP_REF;/);
  assert.match(cli, /lane === 'full' && onlyDevelop && !satisfiedByCache\('full', tipKinds\) \? docsDeltaFromGreen\(tip\) : null/);
  assert.match(cli, /lane = 'fast';\n    unique = reuse\.paths;/);
});

test('preemptsHolder (D279): only a develop push stops only the background gate; the switch turns it off', () => {
  const bg = { label: BACKGROUND_LABEL };
  assert.equal(preemptsHolder(bg, true, {}), true);
  assert.equal(preemptsHolder(bg, false, {}), false, 'a hand-run npm run gate or a promotion queues no new background run');
  assert.equal(preemptsHolder({ label: 'full gate (push)' }, true, {}), false, 'another session\'s blocking push is never stopped');
  assert.equal(preemptsHolder({ label: 'npm run gate:unlocked' }, true, {}), false, 'a hand-run gate is never stopped');
  assert.equal(preemptsHolder(null, true, {}), false);
  assert.equal(preemptsHolder(bg, true, { TILL_GATE_PREEMPT: '0' }), false);
});

test('a stopped background run is untested, never red, and its lock label, priority and push wiring hold (D279)', () => {
  const cli = readFileSync(new URL('../../scripts/pre-push-gate.mjs', import.meta.url), 'utf8');
  assert.match(cli, /return withLock\(BACKGROUND_LABEL, \(\) => \{/);
  assert.match(cli, /if \(preempted\(\)\) return stopByPush\(target\);\n      if \(!deps\.ok\) \{/, 'checked before a dependency failure can turn red');
  assert.match(cli, /if \(!gateOk && preempted\(\)\) return stopByPush\(target\);\n      const verdict = backgroundVerdict/, 'checked before the verdict');
  assert.match(cli, /catch \(error\) \{\n      \/\/ D279[^\n]*\n      if \(preempted\(\)\) return stopByPush\(target\);/);
  assert.match(cli, /markUntested\(sha, 'stopped for a blocking push to develop/);
  assert.match(cli, /runFull\(kinds, tip, toDevelop && fromHook\)/, 'only the hook\'s develop push preempts');
  assert.match(cli, /setPriority\(10\)/, 'the background run yields the CPU');
  assert.match(cli, /const reuse = docsDeltaFromGreen\(target\);\n    if \(reuse\) \{\n      inheritGreen\(target, reuse\.tree, reuse\.paths\.length\);/, 'the background run reuses a full-green tree too');
});

test('D322: develop is gated in the cloud by default, on this machine only when the owner says so (or mistypes)', () => {
  assert.equal(developFull({}).value, 'cloud');
  assert.equal(developFull({ TILL_GATE_DEVELOP_FULL: 'local' }).value, 'local');
  const typo = developFull({ TILL_GATE_DEVELOP_FULL: 'clowd' });
  assert.equal(typo.value, 'local', 'a typo never skips the gate');
  assert.match(typo.warning ?? '', /TILL_GATE_DEVELOP_FULL/);
});

test('D322: commitsWithReceipt lists the commits a counting receipt covers, newest first', () => {
  const commits = [{ sha: 'c3', tree: 't3' }, { sha: 'c2', tree: 't2' }, { sha: 'c1', tree: 't1' }];
  const tag = (/** @type {string} */ tree) => ({ tree, carrier: /** @type {const} */ ('tag') });
  const branch = (/** @type {string} */ tree) => ({ tree, carrier: /** @type {const} */ ('branch') });
  assert.deepEqual(commitsWithReceipt(commits, [tag('t1'), branch('t2')], true).map((c) => c.sha), ['c2', 'c1']);
  assert.deepEqual(commitsWithReceipt(commits, [tag('t1'), branch('t2')], false).map((c) => c.sha), ['c1'], 'branches turned off');
  assert.deepEqual(commitsWithReceipt(commits, [tag('elsewhere')], true), []);
});

test('D322: an engine change picks its area, the suites that import its build, and the conventions, not every suite that says "src"', () => {
  const sources = {
    'test/banking/any.test.mjs': 'nothing',
    'test/agent/uses-camt.test.mjs': "import { parseCamt } from '../../dist/core/banking/camt.js';",
    'test/web/scans-src.test.mjs': "const root = join(ROOT, 'src');",
    'test/hr/other.test.mjs': "import { x } from '../../dist/core/hr/absence.js';",
    'test/style/any.test.mjs': 'nothing',
  };
  const pick = (/** @type {string[]} */ paths) =>
    selectTests(paths, Object.keys(sources), (f) => sources[/** @type {keyof typeof sources} */ (f)]).sort();
  assert.deepEqual(pick(['src/core/banking/camt.ts']), ['test/agent/uses-camt.test.mjs', 'test/banking/any.test.mjs', 'test/style/any.test.mjs']);
  assert.deepEqual(pick(['test/hr/other.test.mjs']), ['test/hr/other.test.mjs', 'test/style/any.test.mjs'], 'a test file: itself and the conventions');
  assert.deepEqual(areaDirs(['src/core/banking/ebics/channel.ts', 'src/api/rest.ts', 'src/core/clock.ts', 'app/src/x.tsx']), ['test/banking/', 'test/api/']);
});

// Joined: a literal platform name would make this file count as a platform-conditional suite (cloud-receipt.test.mjs).
const [MAC, LINUX] = [['dar', 'win'].join(''), ['lin', 'ux'].join('')];

test('D322: where this machine would refuse every nightly receipt, develop is gated here', () => {
  assert.equal(nightRefusedBy({}, MAC), null);
  assert.equal(gatedByNight({}, MAC), true);
  for (const env of [
    { TILL_GATE_CLOUD_RECEIPT: 'ignore' }, { TILL_GATE_CLOUD_RECEIPT: 'acept' }, { TILL_GATE_CLOUD_RECEIPT_BRANCH: 'ignore' },
    { TILL_GATE_CLOUD_RECEIPT_SIGNED: 'on' }, { TILL_GATE_CLOUD_RECEIPT_PLATFORM: 'same' },
  ]) {
    assert.match(String(nightRefusedBy(env, MAC)), new RegExp(Object.keys(env)[0] ?? ''));
    assert.equal(gatedByNight(env, MAC), false, JSON.stringify(env));
  }
  assert.equal(nightRefusedBy({ TILL_GATE_CLOUD_RECEIPT_PLATFORM: 'same' }, LINUX), null);
  assert.equal(gatedByNight({ TILL_GATE_DEVELOP_FULL: 'local' }, MAC), false);
});
