// US-Q00.G1, the D278 guard in its L1 form (D282 points 10 to 12; Q00 "Shadow payroll"): on a `handoff` or `off`
// book nothing used today changes while the in-house engine is built, whatever its shadow holds.
//
// L1 has no shadow file and no shadow verb (both arrive in L2), so this suite is the harness L2 plugs into, and each
// of its checks already passes on today's code and is proven to bite:
//  (i)   the goldens: the hand-off fixture's outputs, its hand-off screens' payloads and its reference checks under
//        `payroll.mode = handoff` and `off` are byte-identical to the recorded goldens, each computed twice; the
//        fixture holds a 40 % split of 4'231.33 (1'692.53) and a garnishment by share, and the same goldens hold under
//        `payroll.rounding = one_rappen` with another `payroll.rounding_account` (the engine keys are inert on the
//        hand-off path, US-Q02.11);
//  (ii)  the checksum walk over every ActionDef with `realm: 'shadow'` (none in L1: the list is asserted empty and
//        equal to the reviewed snapshot), proven to turn red on a fake shadow verb that writes one `audit_log` row;
//  (iii) the byte compare of the hand-off outputs after each such verb, proven red on a fake verb that writes a
//        payroll profile version;
//  (iv)  the mode walk's L1 leg: `settings_set` of `payroll.mode = inhouse` answers `payroll_inhouse_not_ready` and
//        every table checksum is unchanged;
//  (v)   the file-backed fixture: the book file's bytes (WAL checkpointed) are equal before and after the guard's
//        whole sequence, proven red by the fake verb;
//  (f)   the backup check at its no-shadow form: a backup of the hand-off fixture holds no `payroll-shadow` entry
//        and no shadow table, and its file set, manifest tables, schema fingerprint and every snapshot table checksum
//        equal the golden `handoff-backup.json`, recorded with the other goldens and proven equal on develop (so
//        the bundle depends on nothing L1 added). From L2 the full-shadow legs plug in here.
//
// Regenerate the goldens with `TILL_GUARD_RECORD=1 node --test test/payroll/inhouse-guard.test.mjs`, only on a tree
// whose hand-off behaviour is develop's (every L1 default is today's): a golden that differs from develop's output is
// a defect, never a reason to re-record.
//
// SYNTHETIC BY CONSTRUCTION: the people, AHV numbers, IBANs and amounts are invented (guard-support.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import {
  RECORD,
  buildHandoffFixture,
  renderHandoffOutputs,
  renderHandoffScreens,
  referenceChecks,
  tableChecksums,
  checksumDiff,
  checkGolden,
  readGolden,
  differingOutputs,
  shadowVerbs,
  SHADOW_VERB_SNAPSHOT,
  SHADOW_VERB_INPUTS,
  checksumWalk,
  personDispatcher,
  inhouseWriteProbe,
  rest,
  schemaCensus,
  persistedBookDigest,
} from './guard-support.mjs';

const GOLDEN = 'handoff-fixture';

/** Everything the goldens hold for one fixture: the seeding answers, the outputs, the screens, the reference checks. */
function goldenOf(built) {
  return { seed: built.seed, outputs: renderHandoffOutputs(built.fx), screens: renderHandoffScreens(built.fx), references: referenceChecks(built.fx) };
}

/** Assert `value` equals the golden byte for byte (or record it under TILL_GUARD_RECORD=1). */
function assertGolden(value, what) {
  const res = checkGolden(GOLDEN, value);
  if (res.recorded) return;
  assert.notEqual(res.expected, null, `the golden ${GOLDEN}.json is missing: record it with TILL_GUARD_RECORD=1 on a tree that behaves as develop`);
  if (!res.equal) {
    const expected = JSON.parse(res.expected);
    const actual = JSON.parse(res.actual);
    const parts = ['seed', 'outputs', 'screens', 'references'].flatMap((p) => differingOutputs(expected[p], actual[p]).map((k) => `${p}.${k}`));
    assert.fail(`${what}: the hand-off output differs from the golden (${parts.join(', ') || 'shape'}); a default changed a hand-off output`);
  }
}

// --- A shadow verb that is not one: the mutants that prove the walk bites -----------------------------------------

/** A fake shadow verb that writes one row into the book's `audit_log` (mutant (4) of US-Q00.G1). */
function auditWritingVerb() {
  return {
    name: 'payroll_guard_probe_audit',
    kind: 'write:correctable:internal',
    realm: 'shadow',
    summary: 'guard self-test: writes one audit_log row in the book',
    inputSchema: { type: 'object', properties: {} },
    run: (deps, input) => {
      deps.store.db
        .prepare("INSERT INTO audit_log (id, workspace_id, entity_kind, entity_id, action, actor, at, prev_hash, hash) VALUES (?, ?, 'probe', 'probe', 'probe', ?, ?, NULL, 'probe')")
        .run(deps.ids.next('audit_probe'), input.workspaceId, deps.actor, deps.clock.now());
      return { ok: true };
    },
  };
}

/** A fake shadow verb that writes a payroll profile version (mutant (1): r3 R1, the export changes). */
function profileWritingVerb(fx) {
  return {
    ...auditWritingVerb(),
    name: 'payroll_guard_probe_profile',
    summary: 'guard self-test: writes a payroll_profile version through the hand-off verb',
    run: (deps, input) =>
      getAction('payroll_profile_set').run(deps, {
        workspaceId: input.workspaceId,
        employeeId: fx.people.p1,
        profile: { workplace: 'Schattenwerkstatt' },
        idempotencyKey: input.idempotencyKey ?? 'guard-probe-profile-unkeyed',
      }),
  };
}

const PROBE_INPUTS = { payroll_guard_probe_audit: () => ({}), payroll_guard_probe_profile: () => ({}) };

// --- (i) the goldens --------------------------------------------------------------------------------------------------

test('US-Q00.G1 (i): the hand-off goldens under payroll.mode = handoff (the default), each computed twice', () => {
  const built = buildHandoffFixture();
  const first = goldenOf(built);
  const second = goldenOf(built);
  assert.deepEqual(second, first, 'a render inside a rolled-back savepoint leaves no trace: the second render is the first');
  assert.equal(JSON.stringify(second), JSON.stringify(first));
  assertGolden(first, 'handoff');
  // The fixture is what the goldens claim it is: the export runs the changes path, the net-pay preview offsets the
  // open advance, the reference checks executed every delete.
  assert.equal(first.outputs.export_json.body.ok, true);
  assert.ok(first.outputs.export_json.body.mutationCount > 0, 'the export shows changes since the previous export');
  assert.match(first.outputs.export_json.artifact, /"changes"/);
  assert.equal(first.outputs.net_pay_preview.body.preview.totalOffsetMinor, 300000, 'the open advance is offset');
  assert.equal(first.outputs.wage_journal_per_person.body.ok, true);
  assert.equal(first.outputs.wage_journal_summary.body.ok, true);
  for (const verb of ['delete_cost_center', 'project_phase_delete', 'project_delete', 'files_delete']) assert.ok(first.references[verb].body, verb);
  // The split and the garnishment are in the net-pay preview (critic L1 code M3): p4's 40 % of 4'231.33 is 1'692.53.
  const transfers = first.outputs.net_pay_preview.body.preview.transfers;
  const p4 = built.fx.people.p4;
  const p5 = built.fx.people.p5;
  assert.deepEqual(
    transfers.filter((x) => x.employeeId === p4).map((x) => [x.kind, x.amountMinor]).sort(),
    [['net', 423133 - 169253], ['split', 169253]],
    JSON.stringify(transfers.filter((x) => x.employeeId === p4)),
  );
  assert.ok(transfers.some((x) => x.employeeId === p5 && x.kind === 'garnish'), JSON.stringify(transfers.filter((x) => x.employeeId === p5)));
  // Every screen payload answered.
  for (const [name, res] of Object.entries(first.screens)) assert.equal(res.body?.ok, true, `${name}: ${JSON.stringify(res.body).slice(0, 200)}`);
});

test('US-Q00.G1 (i), US-Q02.11: under payroll.rounding = one_rappen and another rounding account the same inputs give the golden bytes (the engine keys are inert on the hand-off path)', () => {
  const settings = { 'payroll.rounding': 'one_rappen', 'payroll.rounding_account': '5710' };
  const built = buildHandoffFixture({ settings });
  const value = goldenOf(built);
  assert.equal(JSON.stringify(goldenOf(built)), JSON.stringify(value), 'computed twice');
  if (!RECORD) assertGolden(value, 'payroll.rounding = one_rappen, payroll.rounding_account = 5710 from the start');
  // A book that changes the keys after its hand-off history: its outputs and screens are still the goldens.
  const later = buildHandoffFixture();
  for (const [key, value] of Object.entries(settings)) must(rest(later.fx, 'settings_set', { key, value, idempotencyKey: `guard-later-${key}` }));
  if (!RECORD) {
    const golden = readGolden(GOLDEN);
    assert.deepEqual(differingOutputs(golden.outputs, renderHandoffOutputs(later.fx)), []);
    assert.deepEqual(differingOutputs(golden.screens, renderHandoffScreens(later.fx)), []);
    assert.deepEqual(differingOutputs(golden.references, referenceChecks(later.fx)), []);
  }
});

test('US-Q00.G1 (i): under payroll.mode = off, and handoff written explicitly, the same inputs give the golden bytes, twice', () => {
  for (const mode of ['off', 'handoff']) {
    const built = buildHandoffFixture({ mode });
    const value = goldenOf(built);
    assert.equal(JSON.stringify(goldenOf(built)), JSON.stringify(value), `${mode}: computed twice`);
    if (!RECORD) assertGolden(value, `mode ${mode} from the start`);
  }
  // A book that goes off after its hand-off history: the outputs are still today's.
  const later = buildHandoffFixture();
  const set = rest(later.fx, 'settings_set', { key: 'payroll.mode', value: 'off', idempotencyKey: 'guard-mode-off-later' });
  assert.equal(set.body.ok, true, JSON.stringify(set.body));
  const golden = readGolden(GOLDEN);
  if (!RECORD) {
    assert.deepEqual(differingOutputs(golden.outputs, renderHandoffOutputs(later.fx)), []);
    assert.deepEqual(differingOutputs(golden.screens, renderHandoffScreens(later.fx)), []);
    assert.deepEqual(differingOutputs(golden.references, referenceChecks(later.fx)), []);
  }
});

test('US-Q00.G1 (i), persisted (critic r2 N1): the book the seeding writes under off, off after history and the rounding keys equals the golden book', () => {
  // The anchor: the default book's every table equals the recorded backup golden's snapshot (proven equal on develop),
  // the idempotency pair aside (the backup verb adds its own row there).
  const base = buildHandoffFixture();
  const golden = readGolden('handoff-backup');
  if (!RECORD) {
    assert.notEqual(golden, null, 'the golden handoff-backup.json is missing');
    const live = tableChecksums(base.fx.db);
    const differing = checksumDiff(golden.snapshot, live).filter((t) => t !== 'idempotency' && t !== 'idempotency_args');
    assert.deepEqual(differing, [], `the default book differs from the golden book: ${differing}`);
  }
  // The keys the variants write themselves, and no other (critic r3 L1).
  const written = ['payroll.mode', 'payroll.rounding', 'payroll.rounding_account'];
  const expected = persistedBookDigest(base.fx.db, { written });
  const variants = {
    off: buildHandoffFixture({ mode: 'off' }).fx,
    one_rappen: buildHandoffFixture({ settings: { 'payroll.rounding': 'one_rappen', 'payroll.rounding_account': '5710' } }).fx,
  };
  const later = buildHandoffFixture().fx;
  must(rest(later, 'settings_set', { key: 'payroll.mode', value: 'off', idempotencyKey: 'guard-mode-off-later' }));
  variants.off_after_history = later;
  for (const [name, fx] of Object.entries(variants)) {
    const differing = checksumDiff(expected, persistedBookDigest(fx.db, { written }));
    assert.deepEqual(differing, [], `${name}: the persisted book differs from the golden book in ${differing.join(', ')}`);
  }
});

test('US-Q00.G1 (i), persisted, bites (critic r3 L1, mutant N-c2): a hand-off step that writes an unrelated setting row under a variant is red', () => {
  const written = ['payroll.mode', 'payroll.rounding', 'payroll.rounding_account'];
  const expected = persistedBookDigest(buildHandoffFixture().fx.db, { written });
  const settingTraces = ['audit_log', 'config_change', 'workspace_setting', 'workspace_setting_change'];
  // Through the verb: every trace of the foreign key shows.
  const viaVerb = buildHandoffFixture({ mode: 'off' }).fx;
  assert.deepEqual(checksumDiff(expected, persistedBookDigest(viaVerb.db, { written })), []);
  must(rest(viaVerb, 'settings_set', { key: 'retainers.auto_generate', value: 'off', idempotencyKey: 'guard-foreign-setting' }));
  assert.deepEqual(checksumDiff(expected, persistedBookDigest(viaVerb.db, { written })), settingTraces);
  // Straight into the table, as a verb that stamps a setting would: the row alone shows.
  const direct = buildHandoffFixture({ settings: { 'payroll.rounding': 'one_rappen' } }).fx;
  direct.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'retainers.auto_generate', '\"on\"', '2026-12-01T08:00:00.000Z', 'studio')").run(direct.workspaceId);
  assert.deepEqual(checksumDiff(expected, persistedBookDigest(direct.db, { written })), ['workspace_setting']);
});

test('US-Q00.G1 (i) bites: a hand-off output that changes is red', () => {
  const built = buildHandoffFixture();
  const golden = readGolden(GOLDEN) ?? goldenOf(built);
  must(rest(built.fx, 'payroll_profile_set', { employeeId: built.fx.people.p3, profile: { weeklyHours: 21 }, idempotencyKey: 'guard-bite-profile' }));
  const differing = differingOutputs(golden.outputs, renderHandoffOutputs(built.fx));
  assert.ok(differing.includes('export_csv') && differing.includes('export_json'), `the export golden turns red: ${differing}`);
});

function must(res) {
  assert.equal(res.body?.ok, true, JSON.stringify(res.body));
  return res.body;
}

// --- (ii) and (iii): the checksum walk and the byte compare ----------------------------------------------------------

test('US-Q00.G1 (ii): the shadow verbs are derived from the registry and equal the reviewed snapshot (L2: catalogue and statutory table)', () => {
  const names = shadowVerbs().map((a) => a.name).sort();
  assert.deepEqual(names, [...SHADOW_VERB_SNAPSHOT].sort(), 'a shadow verb joins SHADOW_VERB_SNAPSHOT and SHADOW_VERB_INPUTS in the commit that adds it');
  assert.ok(names.length >= 5, 'L2 adds the wage-type and statutory verbs');
  assert.deepEqual(Object.keys(SHADOW_VERB_INPUTS).sort(), [...SHADOW_VERB_SNAPSHOT].sort(), 'every snapshot verb has its input, and no input names a verb that is gone');
});

test('US-Q00.G1 (ii, iii): the walk over every shadow verb leaves every book table and every hand-off output as it was', async () => {
  const dispatch = await personDispatcher();
  const built = buildHandoffFixture();
  const golden = RECORD ? renderHandoffOutputs(built.fx) : readGolden(GOLDEN).outputs;
  const before = tableChecksums(built.fx.db);
  assert.deepEqual(checksumWalk(built.fx, { actions: shadowVerbs(), dispatch, goldenOutputs: golden }), []);
  assert.deepEqual(checksumDiff(before, tableChecksums(built.fx.db)), []);
});

test('US-Q00.G1 (ii) bites: a fake shadow verb that writes one audit_log row in the book turns the walk red, keyed and unkeyed', async () => {
  const dispatch = await personDispatcher();
  const built = buildHandoffFixture();
  const problems = checksumWalk(built.fx, { actions: [auditWritingVerb()], inputs: PROBE_INPUTS, dispatch });
  assert.deepEqual(
    problems.map((p) => [p.verb, p.keyed, p.problem, p.tables]),
    [
      ['payroll_guard_probe_audit', true, 'book_changed', ['audit_log']],
      ['payroll_guard_probe_audit', false, 'book_changed', ['audit_log']],
    ],
  );
});

test('US-Q00.G1 (ii) bites: a shadow verb without an input is red, not skipped', async () => {
  const dispatch = await personDispatcher();
  const built = buildHandoffFixture();
  const problems = checksumWalk(built.fx, { actions: [{ ...auditWritingVerb(), name: 'payroll_guard_probe_unscripted' }], inputs: {}, dispatch });
  assert.deepEqual(problems.map((p) => [p.verb, p.problem]), [['payroll_guard_probe_unscripted', 'no_input']]);
});

test('US-Q00.G1 (iii) bites: a fake shadow verb that writes a payroll profile version turns the checksum and the export byte compare red', async () => {
  const dispatch = await personDispatcher();
  const built = buildHandoffFixture();
  const golden = renderHandoffOutputs(built.fx);
  const problems = checksumWalk(built.fx, { actions: [profileWritingVerb(built.fx)], inputs: PROBE_INPUTS, dispatch, goldenOutputs: golden });
  const changed = problems.find((p) => p.problem === 'book_changed');
  assert.ok(changed?.tables.includes('payroll_profile'), JSON.stringify(problems));
  const bytes = problems.find((p) => p.problem === 'handoff_output_changed');
  assert.ok(bytes?.outputs.includes('export_json') && bytes.outputs.includes('export_csv'), JSON.stringify(problems));
});

// --- (iv) the mode walk's L1 leg -------------------------------------------------------------------------------------

test('US-Q00.G1 (iv): settings_set of payroll.mode = inhouse answers payroll_inhouse_not_ready and every table checksum is unchanged', () => {
  const built = buildHandoffFixture();
  const probe = inhouseWriteProbe(built.fx);
  assert.equal(probe.answer.status, 422);
  assert.equal(probe.answer.body.error, 'payroll_inhouse_not_ready');
  assert.deepEqual(probe.changed, []);
  // The same refusal with no reason given, and on an `off` book.
  const off = buildHandoffFixture({ mode: 'off' });
  const before = tableChecksums(off.fx.db);
  const bare = rest(off.fx, 'settings_set', { key: 'payroll.mode', value: 'inhouse', idempotencyKey: 'guard-mode-inhouse-bare' });
  assert.equal(bare.body.error, 'payroll_inhouse_not_ready');
  assert.deepEqual(checksumDiff(before, tableChecksums(off.fx.db)), []);
  if (!RECORD) assert.deepEqual(differingOutputs(readGolden(GOLDEN).outputs, renderHandoffOutputs(built.fx)), []);
});

test('US-Q00.G1 (iv) bites: an accepted mode write moves the workspace_setting checksum', () => {
  const built = buildHandoffFixture();
  const before = tableChecksums(built.fx.db);
  must(rest(built.fx, 'settings_set', { key: 'payroll.mode', value: 'off', idempotencyKey: 'guard-mode-off-bite' }));
  assert.ok(checksumDiff(before, tableChecksums(built.fx.db)).includes('workspace_setting'));
});

// --- (v) the file-backed fixture --------------------------------------------------------------------------------------

/** The book file's bytes after a WAL checkpoint that empties the log. */
function bookBytes(fx, path) {
  fx.db.pragma('wal_checkpoint(TRUNCATE)');
  const wal = `${path}-wal`;
  assert.ok(!existsSync(wal) || statSync(wal).size === 0, 'the WAL is empty after the checkpoint');
  return readFileSync(path);
}

/** The guard's whole L1 sequence on one fixture: renders, reference checks, the mode probe and the walk. */
function guardSequence(fx, dispatch, actions, inputs) {
  renderHandoffOutputs(fx);
  referenceChecks(fx);
  inhouseWriteProbe(fx);
  return checksumWalk(fx, { actions, inputs, dispatch });
}

test('US-Q00.G1 (v): on a file-backed book the file bytes (WAL checkpointed) are equal before and after the guard sequence', async (t) => {
  const dispatch = await personDispatcher();
  const dir = mkdtempSync(join(tmpdir(), 'till-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'book.sqlite');
  const built = buildHandoffFixture({ location: path });
  try {
    const before = bookBytes(built.fx, path);
    assert.deepEqual(guardSequence(built.fx, dispatch, shadowVerbs()), []);
    const after = bookBytes(built.fx, path);
    assert.equal(Buffer.compare(before, after), 0, 'the book file is byte-identical');
    // The file-backed book renders the same outputs as the in-memory one.
    if (!RECORD) assert.deepEqual(differingOutputs(readGolden(GOLDEN).outputs, renderHandoffOutputs(built.fx)), []);
  } finally {
    built.fx.store.close?.();
  }
});

test('US-Q00.G1 (v) bites: a fake shadow verb that writes the book changes the checkpointed file bytes', async (t) => {
  const dispatch = await personDispatcher();
  const dir = mkdtempSync(join(tmpdir(), 'till-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'book.sqlite');
  const built = buildHandoffFixture({ location: path });
  try {
    const before = bookBytes(built.fx, path);
    const problems = guardSequence(built.fx, dispatch, [auditWritingVerb()], PROBE_INPUTS);
    assert.equal(problems.length, 2);
    assert.notEqual(Buffer.compare(before, bookBytes(built.fx, path)), 0);
  } finally {
    built.fx.store.close?.();
  }
});

// --- (f) the backup check at its no-shadow form -----------------------------------------------------------------------

/** The parts of a backup bundle that describe the book: its files, the manifest's tables and shape, the snapshot. */
function backupGoldenOf(bundleDir) {
  const names = readdirSync(bundleDir, { recursive: true }).map(String).sort();
  const manifest = JSON.parse(readFileSync(join(bundleDir, 'manifest.json'), 'utf8'));
  const snapshot = new Database(join(bundleDir, 'data.sqlite'), { readonly: true });
  try {
    return {
      files: names,
      manifestFiles: Object.keys(manifest.files).sort(),
      format: manifest.format,
      tables: manifest.tables,
      entryCount: manifest.entryCount,
      schemaFingerprint: manifest.schemaFingerprint,
      snapshotSchemaCensus: schemaCensus(snapshot),
      snapshot: tableChecksums(snapshot),
    };
  } finally {
    snapshot.close();
  }
}

test('US-Q00.G1 (f), no-shadow form: a backup of the hand-off fixture carries no payroll-shadow entry and equals the golden bundle', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-guard-backup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { fx } = buildHandoffFixture();
  const res = rest({ ...fx, deps: { ...fx.deps, backupDir: dir } }, 'create_backup', { idempotencyKey: 'guard-backup' });
  assert.equal(res.body.ok, true, JSON.stringify(res.body));
  const bundle = readdirSync(dir).filter((n) => n.endsWith('.tillbackup'));
  assert.equal(bundle.length, 1, `one bundle: ${readdirSync(dir)}`);
  const value = backupGoldenOf(join(dir, bundle[0]));
  assert.deepEqual(value.files.filter((n) => /payroll-shadow/i.test(n)), [], 'no shadow entry in the bundle');
  assert.deepEqual(value.manifestFiles, ['data.sqlite']);
  assert.deepEqual(value.snapshotSchemaCensus, [], 'the snapshot holds no payroll_shadow_ object');
  const res2 = checkGolden('handoff-backup', value);
  if (!res2.recorded) {
    assert.notEqual(res2.expected, null, 'the golden handoff-backup.json is missing: record it with TILL_GUARD_RECORD=1 on a tree that behaves as develop');
    if (!res2.equal) {
      const expected = JSON.parse(res2.expected);
      const differing = Object.keys(value).filter((k) => JSON.stringify(expected[k]) !== JSON.stringify(value[k]));
      const tables = checksumDiff(expected.snapshot ?? {}, value.snapshot);
      assert.fail(`the backup differs from the golden (${differing.join(', ')}; snapshot tables: ${tables.join(', ')})`);
    }
  }
});
