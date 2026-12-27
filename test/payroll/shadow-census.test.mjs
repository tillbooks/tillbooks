// US-Q00.G1 (a) and (d), the census of the D278 guard in its L1 form (D282 points 11 and 12, Q00 "Shadow payroll"):
// physical isolation means a book-side reader cannot see a table the book never attached, so the guard proves the
// book never holds or attaches the shadow, and that only the in-house engine reaches it or reads its keys.
//
//  (a) schema: no `payroll_shadow_*` table, index, view or trigger in a fresh book's `sqlite_master` (nor in the seeded
//      hand-off fixture), `PRAGMA database_list` lists `main` only (beside the item history's temporary triggers), and no live in-house table without its twin;
//  (a) source: no file but `shadowStore.ts` and `promote.ts` attaches or detaches a database; no new file opens a
//      SQLite connection; only the in-house engine and its action file import `realm.ts` or `shadowStore.ts`; no
//      hand-off file imports anything from `src/core/payroll/inhouse/`;
//  (a) the census runs on a TWO-workspace fixture book too (both workspaces seeded through the REST door); the shadow
//      file suffix `payroll-shadow` appears in no file under `src/` but `shadowStore.ts` (which L2 creates);
//  (d) keys: a key the D282 build added (derived by comparing the registry with the develop baseline, never typed) is
//      read only under `src/core/payroll/inhouse/`, except the nine hand-off keys; a payroll key assembled at run
//      time (a `payroll.` prefix, a concatenation, a joined array as a settings key) is red outside the engine.
//
// In L1 no shadow exists, so every check passes on today's tree; each one is proven to bite on a mutated input (a fake
// table, a fake source string, a fake import), never by touching a real source file.

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { posix } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SETTINGS } from '../../dist/core/settings/registry.js';
import { getAction } from '../../dist/api/registry.js';
import {
  RECORD,
  FIXTURE_AT,
  SETTINGS_BASELINE_COMMIT,
  HANDOFF_KEYS,
  ATTACH_PINNED,
  OPENER_PINNED,
  INHOUSE_IMPORT_PINNED,
  buildHandoffFixture,
  buildTwoWorkspaceFixture,
  schemaCensus,
  BOOK_TEMP_TRIGGERS,
  shadowSuffixCensus,
  dynamicKeyCensus,
  DYNAMIC_KEY_PINNED,
  readSources,
  attachSites,
  attachCensus,
  openerFiles,
  openerCensus,
  importCensus,
  keyCensus,
  baselineKeysFromGit,
  addedPayrollKeys,
  checkGolden,
  readGolden,
  rewindableIdGen,
} from './guard-support.mjs';

/** A fresh book: the store's own schema and one workspace, as a new install has it. */
function freshBook() {
  const clock = { now: () => FIXTURE_AT };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: rewindableIdGen(), actor: 'studio', embedder: true };
  const created = getAction('create_workspace').run(deps, { name: 'Zensus Muster AG', idempotencyKey: 'census-ws' });
  assert.equal(created.ok, true, JSON.stringify(created));
  return store;
}

/** A source object as `readSources` gives it. */
const src = (path, text) => ({ path, text });

let SOURCES;
const sources = () => (SOURCES ??= readSources());

// --- (a) the book's schema --------------------------------------------------------------------------------------------

test('US-Q00.G1 (a): a fresh book holds no payroll_shadow_ object, lists main only, and no live in-house table', () => {
  const store = freshBook();
  assert.deepEqual(schemaCensus(store.db), []);
  assert.deepEqual(store.db.prepare('PRAGMA database_list').all().map((d) => d.name).filter((name) => name !== 'temp'), ['main']);
  assert.deepEqual(store.db.prepare('SELECT name FROM sqlite_temp_master ORDER BY name').all().map((r) => r.name), [...BOOK_TEMP_TRIGGERS]);
});

test('US-Q00.G1 (a) bites: a temporary table, or a temporary trigger of another name, is red', () => {
  const store = freshBook();
  store.db.exec('CREATE TEMP TABLE payroll_shadow_runs (id TEXT)');
  assert.deepEqual(schemaCensus(store.db), [{ problem: 'temp_object', type: 'table', name: 'payroll_shadow_runs' }]);
  store.db.exec('DROP TABLE temp.payroll_shadow_runs; CREATE TEMP TRIGGER wage_probe AFTER INSERT ON main.item BEGIN SELECT 1; END;');
  assert.deepEqual(schemaCensus(store.db), [{ problem: 'temp_object', type: 'trigger', name: 'wage_probe' }]);
});

test('US-Q00.G1 (a): the seeded hand-off fixture book holds no payroll_shadow_ object and lists main only', () => {
  const { fx } = buildHandoffFixture();
  assert.deepEqual(schemaCensus(fx.db), []);
});

test('US-Q00.G1 (a): the two-workspace fixture book holds no payroll_shadow_ object, lists main only, and both workspaces are seeded', () => {
  const two = buildTwoWorkspaceFixture();
  assert.deepEqual(schemaCensus(two.fx.db), []);
  assert.equal(two.workspaces.length, 2);
  assert.notEqual(two.workspaces[0], two.workspaces[1]);
  for (const ws of two.workspaces) {
    const n = two.fx.db.prepare('SELECT COUNT(*) AS n FROM employee WHERE workspace_id = ?').get(ws).n;
    assert.ok(n >= 1, `workspace ${ws} has its invented people`);
  }
});

test('US-Q00.G1 (a) (3): the shadow file suffix payroll-shadow is named in no file under src/ but shadowStore.ts (none in L1)', () => {
  assert.deepEqual(shadowSuffixCensus(sources()), []);
});

test('US-Q00.G1 (a) (3) bites: the suffix in any other file, in code or a comment, is red; in shadowStore.ts it is green', () => {
  assert.deepEqual(shadowSuffixCensus([src('src/core/data/portability.ts', "const name = `${id}.payroll-shadow.sqlite`;")]), ['src/core/data/portability.ts']);
  assert.deepEqual(shadowSuffixCensus([src('src/core/landscape/copy.ts', '// removes the PAYROLL-SHADOW files beside the book')]), ['src/core/landscape/copy.ts']);
  assert.deepEqual(shadowSuffixCensus([src('src/core/payroll/inhouse/shadowStore.ts', "export const SHADOW_BUNDLE_NAME = 'payroll-shadow.sqlite';")]), []);
});

test('US-Q00.G1 (a) bites: a payroll_shadow_ table, index, view or trigger in the book is red', () => {
  for (const ddl of [
    'CREATE TABLE payroll_shadow_x (id TEXT PRIMARY KEY)',
    'CREATE TABLE t (id TEXT); CREATE INDEX payroll_shadow_ix ON t (id)',
    'CREATE VIEW payroll_shadow_v AS SELECT 1 AS one',
    'CREATE TABLE t (id TEXT); CREATE TRIGGER payroll_shadow_tr AFTER INSERT ON t BEGIN SELECT 1; END',
    // An index on a shadow table counts by the table it belongs to.
    'CREATE TABLE PAYROLL_SHADOW_Y (id TEXT); CREATE INDEX ix_y ON PAYROLL_SHADOW_Y (id)',
  ]) {
    const db = new Database(':memory:');
    db.exec(ddl);
    assert.ok(schemaCensus(db).some((p) => p.problem === 'shadow_in_book'), ddl);
    db.close();
  }
});

test('US-Q00.G1 (a) bites: a second database on the book connection is red', () => {
  const db = new Database(':memory:');
  db.exec("ATTACH DATABASE ':memory:' AS shadow");
  assert.deepEqual(schemaCensus(db).map((p) => p.problem), ['second_database']);
  db.close();
});

test('US-Q00.G1 (a) bites: a live in-house table without its shadow twin is red', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE payroll_person_pay (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)');
  assert.deepEqual(schemaCensus(db, { twinsOf: () => [] }), [{ problem: 'live_table_without_twin', table: 'payroll_person_pay' }]);
  // Its twin is declared by the shadow schema (slice L3), so it passes.
  assert.deepEqual(schemaCensus(db), []);
  db.close();
});

// --- (a) the source: ATTACH, database openers, imports ----------------------------------------------------------------

test('US-Q00.G1 (a): no file under src/ but shadowStore.ts and promote.ts attaches or detaches a database (none today)', () => {
  assert.deepEqual(attachCensus(sources()), []);
  assert.deepEqual(attachSites(sources()), [], 'develop holds no ATTACH or DETACH at all today');
  assert.deepEqual(Object.keys(ATTACH_PINNED), []);
});

test('US-Q00.G1 (a) bites: an ATTACH or DETACH in a SQL string, or an .attach( call, outside the two files is red', () => {
  const mutants = [
    src('src/core/payroll/payout.ts', "db.exec(`ATTACH DATABASE '${path}' AS shadow`);"),
    src('src/core/payroll/payout.ts', "db.prepare('attach ? as shadow').run(path);"),
    src('src/core/reports/x.ts', "const sql = \"ATTACH 'book.payroll-shadow.sqlite' AS s\";"),
    src('src/core/reports/x.ts', "db.exec('DETACH shadow');"),
    src('src/core/reports/x.ts', "db.exec('detach database shadow');"),
    src('src/core/reports/x.ts', 'conn.attach(path, "shadow");'),
    // Critic L1 code L2, mutant M10: an ATTACH assembled by concatenation or a template.
    src('src/core/payroll/payout.ts', "db.exec('ATTACH ' + JSON.stringify(p) + ' AS shadow');"),
    src('src/core/payroll/payout.ts', "let sql = 'attach database';\nsql += ' ' + quote(p) + ' as s';"),
    src('src/core/payroll/payout.ts', "db.exec('detach ' + name);"),
    src('src/core/payroll/payout.ts', "db.exec(`${verb} ATTACH ${quote(p)}${tail}`);"),
    src('src/core/payroll/payout.ts', "let sql = 'select 1;';\nsql += ' ATTACH';"),
  ];
  for (const m of mutants) assert.equal(attachCensus([m]).length, 1, m.text);
  // The same text in the two allowed files is green; a word in a comment or a field named attach is not SQL.
  assert.deepEqual(attachCensus([src('src/core/payroll/inhouse/shadowStore.ts', mutants[0].text), src('src/core/payroll/inhouse/promote.ts', mutants[3].text)]), []);
  assert.deepEqual(
    attachCensus([
      src('src/core/files/a.ts', "// attach the receipt as a Beleg\nconst step = 'attach';\nconst x = input.attach ? '' : ' AND attach = 0';\nerr('invalid_input', { field: 'attach' });"),
      // Assembled strings where attach is not the last token, or is part of a longer word, are not SQL.
      src('src/core/files/b.ts', "const sql = base + ' AND attach = 0';\nconst t = 'attachment ' + name;\nconst u = `${n} attached to ${m}`;"),
    ]),
    [],
  );
});

test('US-Q00.G1 (a): no file under src/ opens a SQLite connection but the pinned ones (shadowStore.ts may join)', () => {
  assert.deepEqual(openerCensus(sources()), []);
  // Every pin still names an opener: a stale pin would hide a removed reason.
  const openers = openerFiles(sources());
  assert.deepEqual(Object.keys(OPENER_PINNED).filter((f) => !openers.includes(f)), []);
});

test('US-Q00.G1 (a): the carry.ts pin holds as written: it opens read-only, and only landscape/copy.ts imports it (train critic LOW-2)', () => {
  const CARRY = 'src/core/instance/carry.ts';
  const carry = sources().find((f) => f.path === CARRY);
  assert.ok(carry, `${CARRY} is a source`);
  // The one connection it opens: read-only, and never a new file.
  const opens = [...carry.text.matchAll(/new (?:Database|GuardedDatabase|SqliteStore|BetterSqlite3)\(([^;]*?)\);/g)].map((m) => m[1]);
  assert.equal(opens.length, 1, `carry.ts opens one connection: ${JSON.stringify(opens)}`);
  assert.match(opens[0], /\breadonly: true\b/, 'carry.ts opens the previous book with readonly: true');
  assert.match(opens[0], /\bfileMustExist: true\b/, 'carry.ts opens the previous book with fileMustExist: true');
  // Its importers: every source whose import, re-export or dynamic import resolves to carry.ts, and every source that
  // names carryInstanceTables, outside carry.ts itself. Both are exactly landscape/copy.ts.
  const resolvesToCarry = (from, spec) =>
    spec.startsWith('.') && posix.join(posix.dirname(from), spec).replace(/\.(js|ts)$/, '') + '.ts' === CARRY;
  const importers = sources()
    .filter((f) => f.path !== CARRY)
    .filter((f) => [...f.text.matchAll(/(?:\bfrom|\bimport\s*\(?)\s*['"]([^'"]+)['"]/g)].some((m) => resolvesToCarry(f.path, m[1])))
    .map((f) => f.path);
  assert.deepEqual(importers, ['src/core/landscape/copy.ts'], 'only landscape/copy.ts imports carry.ts');
  const namers = sources().filter((f) => f.path !== CARRY && /\bcarryInstanceTables\b/.test(f.text)).map((f) => f.path);
  assert.deepEqual(namers, ['src/core/landscape/copy.ts'], 'only landscape/copy.ts names carryInstanceTables');
});

test('US-Q00.G1 (a) bites: a new file that opens a database is red', () => {
  assert.deepEqual(openerCensus([src('src/core/payroll/payout.ts', "const s = new Database(bookPath + '.payroll-shadow.sqlite');")]), ['src/core/payroll/payout.ts']);
  assert.deepEqual(openerCensus([src('src/core/reports/y.ts', 'const store = new SqliteStore({ location });')]), ['src/core/reports/y.ts']);
  assert.deepEqual(openerCensus([src('src/core/payroll/inhouse/shadowStore.ts', 'const db = new Database(path);')]), []);
});

test('US-Q00.G1 (a): only the in-house engine imports from src/core/payroll/inhouse/ (round.ts has no engine importer today)', () => {
  assert.deepEqual(importCensus(sources()), []);
  assert.deepEqual(Object.keys(INHOUSE_IMPORT_PINNED), []);
});

test('US-Q00.G1 (a) bites: a hand-off file importing the in-house engine, or any file importing realm.ts or shadowStore.ts, is red', () => {
  const realm = src('src/core/payroll/inhouse/realm.ts', 'export function payrollRealm() {}');
  const store = src('src/core/payroll/inhouse/shadowStore.ts', 'export function openShadow() {}');
  const round = src('src/core/payroll/inhouse/round.ts', 'export function roundPayroll() {}');
  const rules = (files, opts) => importCensus([realm, store, round, ...files], opts).map((p) => [p.rule, p.file, p.imports]);
  // Mutant (3): payout.ts imports the shadow store.
  assert.deepEqual(rules([src('src/core/payroll/payout.ts', "import { openShadow } from './inhouse/shadowStore.js';")]), [
    [1, 'src/core/payroll/payout.ts', 'src/core/payroll/inhouse/shadowStore.ts'],
  ]);
  // Mutant (7): a hand-off file imports anything from inhouse/ (round.ts), statically, dynamically or by re-export.
  assert.deepEqual(rules([src('src/api/payroll-payout-actions.ts', "export { roundPayroll } from '../core/payroll/inhouse/round.js';")]), [
    [2, 'src/api/payroll-payout-actions.ts', 'src/core/payroll/inhouse/round.ts'],
  ]);
  assert.deepEqual(rules([src('src/core/payroll/handoff.ts', "const m = await import('./inhouse/round.js');")]), [
    [2, 'src/core/payroll/handoff.ts', 'src/core/payroll/inhouse/round.ts'],
  ]);
  // A file elsewhere reaching the realm through a re-exporting file is red too (rule 1 follows re-exports).
  const barrel = src('src/core/reports/payrollBarrel.ts', "export * from '../payroll/inhouse/realm.js';");
  const reader = src('src/core/reports/z.ts', "import { payrollRealm } from './payrollBarrel.js';");
  assert.deepEqual(rules([barrel, reader]), [
    [1, 'src/core/reports/payrollBarrel.ts', 'src/core/payroll/inhouse/realm.ts'],
    [1, 'src/core/reports/z.ts', 'src/core/reports/payrollBarrel.ts'],
  ]);
  // Any other file importing from inhouse/ needs a pin; a pin never opens the realm.
  const other = src('src/core/settings/q.ts', "import { roundPayroll } from '../payroll/inhouse/round.js';");
  assert.deepEqual(rules([other]), [[3, 'src/core/settings/q.ts', 'src/core/payroll/inhouse/round.ts']]);
  assert.deepEqual(rules([other], { pinned: { 'src/core/settings/q.ts': 'probe' } }), []);
  const pinnedRealm = src('src/core/settings/q.ts', "import { payrollRealm } from '../payroll/inhouse/realm.js';");
  assert.deepEqual(rules([pinnedRealm], { pinned: { 'src/core/settings/q.ts': 'probe' } }).map((r) => r[0]), [1]);
  // The in-house engine and its action file may import their own.
  assert.deepEqual(
    rules([
      src('src/core/payroll/inhouse/compute.ts', "import { payrollRealm } from './realm.js';"),
      src('src/api/payroll-inhouse-actions.ts', "import { payrollRealm } from '../core/payroll/inhouse/realm.js';"),
    ]),
    [],
  );
});

// --- (d) the key census ---------------------------------------------------------------------------------------------

/** The develop baseline's payroll-family keys: from git where the commit is present, else the recorded snapshot. */
function baselineKeys() {
  const fromGit = baselineKeysFromGit();
  const golden = checkGolden('settings-keys-baseline', { commit: SETTINGS_BASELINE_COMMIT, keys: fromGit ?? readGolden('settings-keys-baseline')?.keys ?? [] });
  if (fromGit !== null && !RECORD) assert.ok(golden.equal, 'the recorded baseline equals the keys quoted at the baseline commit');
  const recorded = readGolden('settings-keys-baseline');
  assert.notEqual(recorded, null, 'the baseline snapshot is recorded (TILL_GUARD_RECORD=1)');
  assert.equal(recorded.commit, SETTINGS_BASELINE_COMMIT);
  return fromGit ?? recorded.keys;
}

test('US-Q00.G1 (d): the keys the D282 build added are derived from the registry against the develop baseline', () => {
  const added = addedPayrollKeys(SETTINGS.map((d) => d.key), baselineKeys());
  // L1 adds the rounding keys; the claim's payroll.claim_writeoff_account and payroll.claim_only_list join with slice
  // L1c (R-L19, R-L21), every later slice's keys on their own.
  for (const key of ['payroll.rounding', 'payroll.rounding_account', 'payroll.claim_writeoff_account', 'payroll.claim_only_list']) assert.ok(added.includes(key), key);
  // A key that existed on develop is not an added key, even where D282 widened its values (negative_net).
  for (const key of ['payroll.mode', 'payroll.negative_net', 'payroll.pay_net', 'payroll.advances']) assert.ok(!added.includes(key), key);
});

test('US-Q00.G1 (d): an added engine key is read only under src/core/payroll/inhouse/ (the eleven hand-off keys excepted)', () => {
  const added = addedPayrollKeys(SETTINGS.map((d) => d.key), baselineKeys());
  assert.deepEqual(keyCensus(sources(), added), []);
  assert.deepEqual(dynamicKeyCensus(sources()), [], 'no payroll key is assembled at run time outside the engine');
  assert.deepEqual(Object.keys(DYNAMIC_KEY_PINNED), ['src/core/settings/agentPowerSettings.ts']);
  // The hand-off keys of Q00 "Lohn settings" and US-Q00.G1 (d) (critic L1 code L3). Most are registered by a later
  // slice; a listed key that is not registered is never read, so it is fine here.
  // The tenth is L4's `payroll.advance_limit_pct` (US-Q02.15, R-L72): the limit of a hand-off salary advance; the eleventh `payroll.net_pay_resend` (US-Q02.21).
  assert.deepEqual([...HANDOFF_KEYS].sort(), [
    'payroll.advance_limit_pct',
    'payroll.claim_offset', 'payroll.claim_only_list', 'payroll.claim_overpaid', 'payroll.claim_set_off', 'payroll.claim_writeoff_account',
    'payroll.negative_net', 'payroll.net_pay_resend', 'payroll.offset_cap', 'payroll.parallel_run', 'payroll.shadow_in_backup',
  ]);
  // L4's offset keys have one reader each: the offset plan, the set-off and (the cap's note, the limit) the run itself.
  const offsetReaders = keyCensus(sources(), ['payroll.offset_cap', 'payroll.claim_offset', 'payroll.claim_overpaid', 'payroll.claim_set_off', 'payroll.advance_limit_pct'], { handoffKeys: [] });
  assert.deepEqual([...new Set(offsetReaders.map((r) => r.file))].sort(), [
    'src/core/payroll/claimSetOff.ts', 'src/core/payroll/netClaims.ts', 'src/core/payroll/offsets.ts', 'src/core/payroll/payout.ts',
  ]);
  // The claim keys' allowed readers: the claim's own two files, nothing else (a reader elsewhere is red here).
  const claimKeys = ['payroll.claim_writeoff_account', 'payroll.claim_only_list'];
  const readers = keyCensus(sources(), claimKeys, { handoffKeys: [] });
  assert.deepEqual(
    readers.filter((r) => !['src/core/payroll/netClaims.ts', 'src/core/payroll/payout.ts'].includes(r.file)),
    [],
    'a claim key is read only by netClaims.ts (the write-off account) and payout.ts (the claim-only list)',
  );
  for (const key of claimKeys) assert.ok(readers.some((r) => r.key === key), `${key} is read (the census sees the read)`);
});

test('US-Q00.G1 (d) bites: a payroll key assembled at run time outside the engine is red (critic L1 code L2, mutant M12)', () => {
  const added = ['payroll.rounding', 'payroll.rounding_account'];
  const red = [
    src('src/core/payroll/payout.ts', "const r = getSetting(ctx, ['payroll', 'rounding'].join('.'));"),
    src('src/core/payroll/payout.ts', "const r = getSetting(ctx, 'payroll.' + name);"),
    src('src/core/payroll/payout.ts', "const r = settingInForce(ctx, 'payroll.round' + 'ing').value;"),
    src('src/core/payroll/payout.ts', 'const r = answeredSetting(ctx, `payroll.${name}`);'),
    src('src/core/payroll/payout.ts', "const P = 'payroll.';\nconst r = settingAnswer(ctx, P + 'rounding');"),
    src('src/core/payroll/payout.ts', "const k = ['payroll', 'rounding'].join('.');\nconst r = getSetting(ctx, k);"),
    src('src/core/reports/r.ts', "const r = getSetting(ctx, `${'payroll'}.rounding`);"),
  ];
  for (const m of red) assert.ok(keyCensus([m], added).length >= 1, m.text);
  const green = [
    // The in-house engine may assemble its own keys; a choice between whole literal keys is static.
    src('src/core/payroll/inhouse/compute.ts', "const r = getSetting(ctx, ['payroll', 'rounding'].join('.'));"),
    src('src/core/payroll/payout.ts', "const setting = zero ? 'payroll.zero_net' : 'payroll.negative_net';\nconst v = getSetting(ctx, setting);"),
    // A key that is not of the payroll family, assembled, is another lane's.
    src('src/core/reports/r.ts', "const v = getSetting(ctx, 'vat.' + name);"),
  ];
  for (const m of green) assert.deepEqual(keyCensus([m], added), [], m.text);
  // A pin with its reason turns a red file green.
  assert.deepEqual(keyCensus([red[0]], added, { dynamicPinned: { 'src/core/payroll/payout.ts': 'probe' } }), []);
});

test('US-Q00.G1 (d) bites: a hand-off read of an engine key is red, in any read shape; the in-house engine and the hand-off keys are green', () => {
  const added = ['payroll.rounding', 'payroll.rounding_account', 'payroll.claim_writeoff_account'];
  const red = [
    src('src/core/payroll/payout.ts', "const mode = getSetting(ctx, 'payroll.rounding');"),
    src('src/core/payroll/payout.ts', "const K = 'payroll.rounding_account';\nconst acc = settingAnswer(ctx, K);"),
    src('src/core/reports/r.ts', 'const v = answeredSetting(ctx, `payroll.rounding`);'),
    src('src/core/reports/r.ts', "db.prepare(\"SELECT value_json FROM workspace_setting WHERE key = 'payroll.rounding' AND workspace_id = ?\").get(ws);"),
  ];
  for (const m of red) assert.ok(keyCensus([m], added).length >= 1, m.text);
  const green = [
    src('src/core/payroll/inhouse/compute.ts', "const r = getSetting(ctx, 'payroll.rounding');"),
    src('src/core/payroll/claims.ts', "const acc = getSetting(ctx, 'payroll.claim_writeoff_account');"),
    // A comment or a sentence that names a key is not a read.
    src('src/core/payroll/payout.ts', "// reads `payroll.rounding` only in-house\nconst d = 'Under payroll.rounding the in-house compute rounds once.';"),
    // A longer key that starts with an added key's name is a different key.
    src('src/core/payroll/payout.ts', "const k = 'payroll.rounding_mode_legacy';"),
    // Defining a key is not reading it.
    src('src/core/settings/registry.ts', "{ key: 'payroll.rounding' }"),
  ];
  for (const m of green) assert.deepEqual(keyCensus([m], added), [], m.text);
});
