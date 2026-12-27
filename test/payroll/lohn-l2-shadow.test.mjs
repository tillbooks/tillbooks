// Lohn L2 (D282 points 10 to 12, Q00 "Shadow payroll", Q04 US-Q04.23 to .27, .44, Q03 US-Q03.4): the shadow machinery
// and the first shadow verbs, the wage-type catalogue and the statutory table.
//
// Each test names the L2 attack of the slice row it covers. The book side is held by the checksum walk of
// `inhouse-guard.test.mjs`; here the shadow side: one file per workspace (§H-TENANT), created by the first shadow
// write only, append-only, idempotent on rows through `payroll_shadow_replays`, its own generation, the agent seat
// refused before the dial with a field-names-only trace, and the catalogue and table answers themselves.
//
// SYNTHETIC BY CONSTRUCTION: every person, AHV number, IBAN and amount is invented (guard-support.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { shadowPathOf, prepareShadowDb, SHADOW_GENERATION } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { shadowTableNames } from '../../dist/core/payroll/inhouse/schema.js';
import { companyCarMonthlyMinor } from '../../dist/core/payroll/inhouse/statutory.js';
import { fixtureDb } from '../support/access-fixture.mjs';
import { recordPromotion } from './promotions-support.mjs';
import { readdirSync as listDir, readFileSync as readText } from 'node:fs';
import {
  buildHandoffFixture, rest, tableChecksums, checksumDiff, CANARY_NEEDLES, LIVE_ONLY_VERBS, SHADOW_VERB_INPUTS, PERSON_SEAT,
} from './guard-support.mjs';

/** A file-backed hand-off fixture in its own folder, closed and removed after the test. */
function fileFixture(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-l2-'));
  const path = join(dir, 'book.sqlite');
  const built = buildHandoffFixture({ location: path, ...opts });
  t.after(() => {
    built.fx.store.close?.();
    rmSync(dir, { recursive: true, force: true });
  });
  return { ...built, dir, path };
}

/** The stored `inhouse` row exactly as the released build's `settings_set` wrote it (R-L35). */
function storeInhouse(fx) {
  fx.db.prepare(
    `INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '"inhouse"', '2026-12-01T08:00:00.000Z', 'studio')
     ON CONFLICT(workspace_id, key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(fx.workspaceId);
  assert.equal(fx.db.prepare("SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = 'payroll.mode'").get(fx.workspaceId).value_json, '"inhouse"');
}

const ok = (res) => {
  assert.equal(res.body?.ok, true, JSON.stringify(res.body));
  return res.body;
};

/** Read-only rows of one shadow table straight from the file. */
function shadowRows(path, workspaceId, table) {
  const db = new Database(shadowPathOf(path, workspaceId), { readonly: true });
  try {
    return db.prepare(`SELECT * FROM ${table}`).all();
  } finally {
    db.close();
  }
}

function secondWorkspace(fx) {
  const created = getAction('create_workspace').run(fx.deps, { name: 'Zweite Muster AG', idempotencyKey: 'l2-ws-b' });
  assert.equal(created.ok, true, JSON.stringify(created));
  return created.workspaceId;
}

// --- The file: created by the first shadow write only, one per workspace ------------------------------------------

test('L2: no shadow file before a shadow write; a read creates none; a refused first write leaves none; the seed is created once', (t) => {
  const { fx, dir, path } = fileFixture(t);
  const shadowFiles = () => readdirSync(dir).filter((f) => f.includes('payroll-shadow'));
  assert.deepEqual(shadowFiles(), []);
  const listed = ok(rest(fx, 'list_payroll_wagetypes', {}));
  assert.deepEqual([listed.wagetypes, listed.seeded], [[], false]);
  ok(rest(fx, 'list_payroll_statutory', { year: 2026 }));
  assert.deepEqual(shadowFiles(), [], 'a read creates nothing');
  // A refused first write (custom types are off) rolls back and removes the fresh file.
  const refused = rest(fx, 'payroll_wagetype_set', { number: '4100', create: true, name: 'Homeoffice', accountNumber: '5800', idempotencyKey: 'l2-custom-off' });
  assert.equal(refused.body.error, 'custom_wagetypes_off');
  assert.deepEqual(shadowFiles(), [], 'a refused first write leaves no file');
  ok(rest(fx, 'payroll_wagetype_set', { number: '1000', name: 'Monatslohn Basis', idempotencyKey: 'l2-first' }));
  assert.deepEqual(shadowFiles(), [`book.sqlite.payroll-shadow.${fx.workspaceId}.sqlite`]);
  ok(rest(fx, 'payroll_statutory_set', { key: 'in_kind.lunch_day', year: 2026, value: '10.00', note: 'Merkblatt 2.01', idempotencyKey: 'l2-second' }));
  const seeded = shadowRows(path, fx.workspaceId, 'payroll_shadow_wagetypes').filter((r) => r.seeded === 1);
  assert.equal(seeded.length, 16, 'the seed is written once, by the first write');
  const audit = shadowRows(path, fx.workspaceId, 'payroll_shadow_audit');
  assert.equal(audit.filter((r) => r.action === 'seeded').length, 1);
  // The book holds no shadow table.
  assert.equal(fx.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'payroll_shadow_%'").get().n, 0);
});

test('L2 §H-TENANT: two workspaces in one store each get their own file; W-A never reads W-B rows; a W-B reference from W-A is reference_other_workspace', (t) => {
  const { fx, path } = fileFixture(t);
  const wsB = secondWorkspace(fx);
  const kstB = ok(rest(fx, 'create_cost_center', { workspaceId: wsB, code: 'KST-B1', name: 'Fremd', idempotencyKey: 'l2-kst-b' })).costCenterId;
  ok(rest(fx, 'payroll_wagetype_set', { number: '1000', name: 'Lohn A', idempotencyKey: 'l2-a' }));
  ok(rest(fx, 'payroll_wagetype_set', { workspaceId: wsB, number: '1000', name: 'Lohn B', idempotencyKey: 'l2-b' }));
  assert.ok(existsSync(shadowPathOf(path, fx.workspaceId)) && existsSync(shadowPathOf(path, wsB)));
  for (const [ws, name] of [[fx.workspaceId, 'Lohn A'], [wsB, 'Lohn B']]) {
    for (const table of shadowTableNames()) {
      const rows = shadowRows(path, ws, table);
      assert.ok(rows.every((r) => r.workspace_id === ws), `${table} of ${ws} holds only its own rows`);
    }
    const listed = ok(rest(fx, 'list_payroll_wagetypes', { workspaceId: ws, number: '1000' }));
    assert.equal(listed.wagetypes[0].name, name);
  }
  const foreign = rest(fx, 'payroll_wagetype_set', { number: '1100', costCenterId: kstB, idempotencyKey: 'l2-foreign' });
  assert.equal(foreign.body.error, 'reference_other_workspace');
  const unknown = rest(fx, 'payroll_wagetype_set', { number: '1100', costCenterId: 'cc_nowhere', idempotencyKey: 'l2-unknown' });
  assert.equal(unknown.body.error, 'not_found');
  const account = rest(fx, 'payroll_wagetype_set', { number: '1100', accountNumber: '5999', idempotencyKey: 'l2-acc' });
  assert.equal(account.body.error, 'account_unmapped');
  // A file planted with another workspace's row is refused, never read.
  const db = new Database(shadowPathOf(path, wsB));
  db.prepare('DROP TRIGGER payroll_shadow_wagetypes_no_update').run();
  db.prepare('UPDATE payroll_shadow_wagetypes SET workspace_id = ? WHERE number = ?').run(fx.workspaceId, '1100');
  db.close();
  assert.equal(rest(fx, 'list_payroll_wagetypes', { workspaceId: wsB }).body.error, 'shadow_tenant_mismatch');
});

test('L2 reference_missing (r5 N1): the reference deletes answer exactly as with no shadow, and a deleted reference is listed reference_missing', (t) => {
  const plain = fileFixture(t);
  const full = fileFixture(t);
  for (const [verb, make] of Object.entries(SHADOW_VERB_INPUTS)) {
    if (getAction(verb).kind !== 'write') continue;
    if (LIVE_ONLY_VERBS.includes(verb)) assert.equal(rest(full.fx, verb, make(full.fx)).body.error, 'payroll_mode_not_inhouse', verb);
    else ok(rest(full.fx, verb, make(full.fx)));
  }
  // KST-900 carries the wage journal's lines, so its delete is refused, the same answer with and without the shadow.
  const del = (fx) => rest(fx, 'delete_cost_center', { costCenterId: fx.refs.costCenterId, idempotencyKey: 'l2-del-kst' }).body;
  assert.deepEqual(del(full.fx), del(plain.fx));
  // A cost centre nothing in the book names is deleted as with no shadow, and the shadow row naming it is then listed.
  const kst = (fx) => ok(rest(fx, 'create_cost_center', { code: 'KST-901', name: 'Lager', idempotencyKey: 'l2-kst-901' })).costCenterId;
  const ccFull = kst(full.fx);
  const ccPlain = kst(plain.fx);
  ok(rest(full.fx, 'payroll_wagetype_set', { number: '1100', costCenterId: ccFull, idempotencyKey: 'l2-ref-901' }));
  const gone = (fx, id) => rest(fx, 'delete_cost_center', { costCenterId: id, idempotencyKey: 'l2-del-901' }).body;
  assert.deepEqual(gone(full.fx, ccFull), gone(plain.fx, ccPlain));
  const listed = ok(rest(full.fx, 'list_payroll_wagetypes', {}));
  assert.deepEqual(listed.wagetypes.find((w) => w.number === '1100').referenceMissing, ['cost_center_id']);
  assert.equal(listed.warnings[0].code, 'reference_missing');
  assert.equal(listed.wagetypes.find((w) => w.number === '1000').referenceMissing, undefined, 'KST-900, P-7, its phase stand');
});

// --- Append-only, idempotent on rows ------------------------------------------------------------------------------

test('L2 append-only: every shadow table refuses UPDATE and DELETE; a used type is never deleted, only retired', (t) => {
  const { fx, path } = fileFixture(t);
  ok(rest(fx, 'payroll_wagetype_set', { number: '1000', name: 'Monatslohn Basis', idempotencyKey: 'l2-ao' }));
  ok(rest(fx, 'payroll_statutory_set', { key: 'in_kind.lunch_day', year: 2026, value: '10.00', note: 'Merkblatt 2.01', idempotencyKey: 'l2-ao-s' }));
  const db = new Database(shadowPathOf(path, fx.workspaceId));
  try {
    for (const table of shadowTableNames()) {
      if (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n === 0) continue;
      assert.throws(() => db.prepare(`UPDATE ${table} SET workspace_id = workspace_id`).run(), /append-only|abort|not allowed/i, `${table} UPDATE`);
      assert.throws(() => db.prepare(`DELETE FROM ${table}`).run(), /append-only|abort|not allowed/i, `${table} DELETE`);
    }
  } finally {
    db.close();
  }
  assert.equal(getAction('payroll_wagetype_delete'), undefined, 'there is no delete verb');
  const retired = ok(rest(fx, 'payroll_wagetype_retire', { number: '1000', reason: 'ersetzt', idempotencyKey: 'l2-ret' }));
  assert.equal(retired.wagetype.retired, true);
  const all = ok(rest(fx, 'list_payroll_wagetypes', { number: '1000', includeRetired: true, history: true }));
  assert.deepEqual(all.history.map((v) => [v.version, v.retired]), [[1, false], [2, false], [3, true]]);
  assert.equal(rest(fx, 'payroll_wagetype_set', { number: '1000', name: 'Wieder', idempotencyKey: 'l2-ret-set' }).body.error, 'wagetype_retired');
  const back = ok(rest(fx, 'payroll_wagetype_set', { number: '1000', reactivate: true, idempotencyKey: 'l2-ret-back' }));
  assert.equal(back.wagetype.retired, false);
});

test('L2 idempotent on rows: a replay answers the first answer and adds no row; the same key with other arguments is idempotency_key_conflict', (t) => {
  const { fx, path } = fileFixture(t);
  const input = { key: 'ahv.rate_total_pct', year: 2026, value: '8.7', note: 'Merkblatt 2.01', idempotencyKey: 'l2-idem' };
  const first = ok(rest(fx, 'payroll_statutory_set', input));
  const count = (table) => shadowRows(path, fx.workspaceId, table).length;
  const before = Object.fromEntries(shadowTableNames().map((tb) => [tb, count(tb)]));
  const bookBefore = tableChecksums(fx.db);
  const second = ok(rest(fx, 'payroll_statutory_set', input));
  assert.deepEqual(second, first);
  assert.deepEqual(Object.fromEntries(shadowTableNames().map((tb) => [tb, count(tb)])), before);
  assert.equal(before.payroll_shadow_replays, 1);
  const conflict = rest(fx, 'payroll_statutory_set', { ...input, value: '9.0' });
  assert.equal(conflict.body.error, 'idempotency_key_conflict');
  assert.deepEqual(conflict.body.fields, ['value'], 'the conflict names what differs, as in the book');
  // Asked before the verb reads its input: a value it would refuse is still the same key with another argument.
  assert.deepEqual(rest(fx, 'payroll_statutory_set', { ...input, value: 'x' }).body.fields, ['value']);
  assert.deepEqual(checksumDiff(bookBefore, tableChecksums(fx.db)), [], 'neither replay nor conflict touches the book');
});

test('L2 two processes, one first write each: the second to finish starts over on the file the first put in place; neither loses a row, and a refused one deletes nothing', (t) => {
  for (const second of ['commits', 'is refused']) {
    const { fx, dir, path } = fileFixture(t);
    const target = shadowPathOf(path, fx.workspaceId);
    // The other process's whole first write runs just before this one puts its file in place.
    const real = fs.linkSync;
    let raced = 0;
    fs.linkSync = (from, to) => {
      if (raced === 0) {
        raced += 1;
        ok(rest(fx, 'payroll_wagetype_set', { number: '1000', name: 'Vom anderen Prozess', idempotencyKey: `l2-race-other-${second}` }));
      }
      return real(from, to);
    };
    syncBuiltinESMExports();
    let mine;
    try {
      mine = rest(fx, 'payroll_wagetype_set', { number: '1100', name: 'Von hier', idempotencyKey: `l2-race-mine-${second}` });
    } finally {
      fs.linkSync = real;
      syncBuiltinESMExports();
    }
    assert.equal(raced, 1);
    ok(mine);
    if (second === 'is refused') {
      const refused = rest(fx, 'payroll_wagetype_set', { number: '4100', create: true, name: 'Eigene', accountNumber: '5800', idempotencyKey: 'l2-race-refused' });
      assert.equal(refused.body.error, 'custom_wagetypes_off');
    }
    assert.ok(existsSync(target));
    const rows = shadowRows(path, fx.workspaceId, 'payroll_shadow_wagetypes');
    assert.equal(rows.filter((r) => r.seeded === 1).length, 16, 'one seed');
    assert.deepEqual(rows.filter((r) => r.seeded === 0).map((r) => r.name), ['Vom anderen Prozess', 'Von hier']);
    assert.equal(shadowRows(path, fx.workspaceId, 'payroll_shadow_replays').length, 2);
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes('payroll-shadow') && !/\.sqlite(-wal|-shm)?$/.test(f)), [], 'no temporary file');
  }
});

// --- The generation --------------------------------------------------------------------------------------------------

test('L2 shadow_generation_newer: a shadow file of a newer generation is refused on read and write, and left as it was', (t) => {
  const { fx, path } = fileFixture(t);
  ok(rest(fx, 'payroll_wagetype_set', { number: '1000', name: 'Monatslohn Basis', idempotencyKey: 'l2-gen' }));
  const file = shadowPathOf(path, fx.workspaceId);
  const db = new Database(file);
  db.pragma(`user_version = ${SHADOW_GENERATION + 1}`);
  db.close();
  const bytes = readFileSync(file);
  assert.equal(rest(fx, 'list_payroll_wagetypes', {}).body.error, 'shadow_generation_newer');
  assert.equal(rest(fx, 'payroll_wagetype_set', { number: '1100', name: 'X', idempotencyKey: 'l2-gen-2' }).body.error, 'shadow_generation_newer');
  assert.equal(Buffer.compare(bytes, readFileSync(file)), 0);
});

test('L2 r7 LOW n: a shadow-only generation bump copies the file to pre-upgrade/ before it migrates', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-l2-gen-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'book.sqlite.payroll-shadow.ws_9.sqlite');
  const db = new Database(file);
  prepareShadowDb(db, file);
  db.prepare("INSERT INTO payroll_shadow_replays (workspace_id, verb, idem_key, args_json, answer_json, at) VALUES ('ws_9', 'v', 'k', 's', '{}', 'now')").run();
  let migrated = false;
  prepareShadowDb(db, file, { generation: SHADOW_GENERATION + 1, migrations: { [SHADOW_GENERATION + 1]: () => { migrated = true; } }, env: { TILL_BACKUP_DIR: join(dir, 'bk'), TILL_PRE_UPGRADE_BACKUP: 'required' } });
  assert.equal(migrated, true);
  assert.equal(db.pragma('user_version', { simple: true }), SHADOW_GENERATION + 1);
  db.close();
  const pre = join(dir, 'bk', 'pre-upgrade');
  const [stamp] = readdirSync(pre);
  assert.match(stamp, new RegExp(`shadow-generation-${SHADOW_GENERATION}$`));
  const copy = new Database(join(pre, stamp, 'book.sqlite.payroll-shadow.ws_9.sqlite'), { readonly: true });
  assert.equal(copy.pragma('user_version', { simple: true }), SHADOW_GENERATION, 'the copy is the file before the migration');
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM payroll_shadow_replays').get().n, 1);
  copy.close();
});

// --- The modes -------------------------------------------------------------------------------------------------------

test('L2 mode gate: under off every L2 verb answers payroll_mode_off; a stored inhouse acts as handoff (R-L35) and writes the shadow', (t) => {
  const off = fileFixture(t, { mode: 'off' });
  for (const [verb, make] of Object.entries(SHADOW_VERB_INPUTS)) {
    assert.equal(rest(off.fx, verb, make(off.fx)).body.error, 'payroll_mode_off', verb);
  }
  assert.ok(!readdirSync(off.dir).some((f) => f.includes('payroll-shadow')));
  const legacy = fileFixture(t);
  storeInhouse(legacy.fx);
  const before = tableChecksums(legacy.fx.db);
  const written = ok(rest(legacy.fx, 'payroll_wagetype_set', { number: '1000', name: 'Monatslohn Basis', idempotencyKey: 'l2-legacy' }));
  assert.equal(written.realm, 'shadow');
  assert.deepEqual(checksumDiff(before, tableChecksums(legacy.fx.db)), [], 'a stored inhouse never makes the book live');
});

// --- The agent seat (recut critic M1, mutants 10 to 12) ---------------------------------------------------------------

/** Every row of the four agent tables, as text. */
function agentRowsText(fx) {
  return ['agent_session', 'agent_turn', 'agent_call', 'agent_action'].map((tb) => JSON.stringify(fx.db.prepare(`SELECT * FROM ${tb}`).all())).join('\n');
}

for (const level of ['none', 'ask', 'auto']) {
  test(`L2 agent seat (dial ${level}): every shadow write answers person_only before the dial, writes nothing to the shadow, drafts nothing, and the trace keeps field names only`, (t) => {
    const { fx, dir } = fileFixture(t);
    if (level !== 'none') {
      for (const capability of ['customize', 'post']) ok(rest(fx, 'set_agent_dial', { capability, level, idempotencyKey: `l2-dial-${capability}-${level}` }));
    }
    const agent = { ...fx.deps, actor: 'agent' };
    const call = (verb, input) => handleRest(verb, { workspaceId: fx.workspaceId, ...input }, agent).body;
    const before = tableChecksums(fx.db);
    const writes = Object.entries(SHADOW_VERB_INPUTS).filter(([verb]) => getAction(verb).kind === 'write');
    for (const [verb, make] of writes) {
      const input = make(fx);
      assert.equal(call(verb, input).error, 'person_only', verb);
      const wrapped = call('call_tool', { name: verb, args: { workspaceId: fx.workspaceId, ...input } });
      assert.equal(wrapped.error, 'call_tool_not_dispatchable', verb);
      assert.equal(wrapped.reason, getAction(verb).consequenceTag === 'human-only' ? 'human_only' : 'shadow_realm');
    }
    assert.ok(!readdirSync(dir).some((f) => f.includes('payroll-shadow')), 'nothing reached the shadow file');
    const changed = checksumDiff(before, tableChecksums(fx.db));
    assert.ok(changed.every((tb) => ['agent_session', 'agent_turn', 'agent_call'].includes(tb)), `only the trace moved: ${changed}`);
    assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM agent_action').get().n, 0, 'no Vorschlag');
    const rows = fx.db.prepare("SELECT verb, args_json, entity_ref, mode, decision_reason FROM agent_call WHERE verb LIKE 'payroll_%' OR verb = 'call_tool'").all();
    assert.equal(rows.length, writes.length * 2);
    for (const r of rows) {
      const args = JSON.parse(r.args_json);
      assert.deepEqual(Object.keys(args), ['fields'], r.args_json);
      assert.ok(args.fields.every((f) => typeof f === 'string'));
      assert.equal(r.entity_ref, null);
    }
    const text = agentRowsText(fx);
    for (const needle of CANARY_NEEDLES) assert.ok(!text.includes(needle), `the canary ${needle} is in an agent table`);
    // A shadow read by the agent is executed, and its row keeps field names only too.
    const read = call('list_payroll_statutory', { year: 2026 });
    assert.notEqual(read.error, 'person_only');
    const readRow = fx.db.prepare("SELECT args_json FROM agent_call WHERE verb = 'list_payroll_statutory'").get();
    assert.deepEqual(JSON.parse(readRow.args_json), { fields: ['workspaceId', 'year'] });
  });
}

test('L2 an agent seat without the payroll right hears which right it lacks, the same on the wire, at the registry door and from explain_permission', (t) => {
  const { fx, dir } = fileFixture(t);
  // The first invitation gives the agent a seat of its own; the role is narrowed through the verb.
  ok(rest(fx, 'invite_member', { email: 'treuhand@muster.example', role: 'viewer', idempotencyKey: 'l2-inv' }));
  const seat = ok(rest(fx, 'list_members', {})).members.find((m) => m.actorId === 'agent');
  ok(rest(fx, 'set_role', { memberId: seat.memberId, role: 'viewer', idempotencyKey: 'l2-role' }));
  const agent = { ...fx.deps, actor: 'agent' };
  for (const [verb, make] of Object.entries(SHADOW_VERB_INPUTS).filter(([v]) => getAction(v).kind === 'write')) {
    const input = { workspaceId: fx.workspaceId, ...make(fx) };
    const wire = handleRest(verb, input, agent).body;
    const door = getAction(verb).run(agent, input);
    const said = getAction('explain_permission').run(agent, { workspaceId: fx.workspaceId, verb, input: make(fx) });
    assert.deepEqual([said.verdict, said.reason], ['refuse', 'permission_denied'], verb);
    const first = said.capabilities.find((c) => !c.held).capability;
    assert.match(first, /^hr\.(payroll|manage)$/, verb);
    for (const res of [wire, door]) assert.deepEqual([res.error, res.capability, res.role], ['permission_denied', first, 'viewer'], verb);
  }
  assert.ok(!readdirSync(dir).some((f) => f.includes('payroll-shadow')));
});

test('L2 the person seat still writes, and its call adds no agent row', (t) => {
  const { fx } = fileFixture(t);
  assert.equal(fx.deps.actor, PERSON_SEAT);
  ok(rest(fx, 'payroll_wagetype_set', SHADOW_VERB_INPUTS.payroll_wagetype_set(fx)));
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM agent_call').get().n, 0);
});

// --- The catalogue -----------------------------------------------------------------------------------------------------

test('L2 seed bases (UVV Art. 115, AHVV Art. 6, FamZG Art. 16, Wegleitung Rz 15, 16, 27): the tax wage and the insurance bases are set one by one', (t) => {
  const { fx } = fileFixture(t);
  const set = (input) => ok(rest(fx, 'payroll_wagetype_set', { idempotencyKey: `l2-base-${input.number}-${input.laZiffer ?? ''}`, ...input })).wagetype;
  set({ number: '1000' });
  const seen = (number) => {
    const w = ok(rest(fx, 'list_payroll_wagetypes', { number })).wagetypes[0];
    return [w.laZiffer, w.flags.ahv, w.flags.fak, w.flags.uvg];
  };
  // Family allowances: tax wage under Ziffer 1, in no social insurance base. A board fee: AHV and FAK. A commission: all.
  assert.deepEqual(['3500', '3510', '2400', '2200'].map(seen), [['1', false, false, false], ['1', false, false, false], ['6', true, true, false], ['1', true, true, true]]);
  // An irregular commission goes under Ziffer 3 by the person's own setting; its bases stay.
  set({ number: '2200', laZiffer: '3' });
  assert.deepEqual(seen('2200'), ['3', true, true, true]);
  // What exceeds the usual family allowance is wage; a birth allowance is outside the AHV wage and premium-liable.
  ok(rest(fx, 'settings_set', { key: 'payroll.custom_wagetypes', value: 'on', idempotencyKey: 'l2-base-own' }));
  const flags = { ahv: true, alv: true, uvg: true, fak: true, ktg: true, qst: true };
  set({ number: '3590', create: true, name: 'Kinderzulage über dem üblichen Rahmen', accountNumber: '5000', laZiffer: '1', flags });
  set({ number: '3520', create: true, name: 'Geburtszulage', accountNumber: '5000', laZiffer: '1', flags: { ...flags, ahv: false, alv: false, fak: false } });
  assert.deepEqual([seen('3590'), seen('3520')], [['1', true, true, true], ['1', false, false, true]]);
});

test('L2 catalogue (US-Q04.23 to .25, .27, US-Q03.4): flat allowances and own types behind their settings, the QST category fixed, a change opens a version', (t) => {
  const { fx } = fileFixture(t);
  ok(rest(fx, 'payroll_wagetype_set', { number: '1000', idempotencyKey: 'l2-cat-seed' }));
  let listed = ok(rest(fx, 'list_payroll_wagetypes', {}));
  assert.ok(!listed.wagetypes.some((w) => w.kind === 'flat_allowance'), 'flat allowances hidden while off');
  assert.equal(rest(fx, 'payroll_wagetype_set', { number: '3000', name: 'Pauschale', idempotencyKey: 'l2-flat-off' }).body.error, 'flat_allowances_off');
  ok(rest(fx, 'settings_set', { key: 'payroll.flat_allowances', value: 'on', idempotencyKey: 'l2-flat-on' }));
  listed = ok(rest(fx, 'list_payroll_wagetypes', {}));
  assert.equal(listed.wagetypes.find((w) => w.number === '3000').laZiffer, '13.2.3');
  ok(rest(fx, 'settings_set', { key: 'payroll.custom_wagetypes', value: 'on', idempotencyKey: 'l2-custom-on' }));
  const created = ok(rest(fx, 'payroll_wagetype_set', { number: '4100', create: true, name: 'Homeoffice', accountNumber: '5800', flags: { ahv: true }, idempotencyKey: 'l2-custom' }));
  assert.equal(created.wagetype.version, 1);
  assert.equal(rest(fx, 'payroll_wagetype_set', { number: '4100', create: true, name: 'Nochmal', accountNumber: '5800', idempotencyKey: 'l2-taken' }).body.error, 'wagetype_number_taken');
  assert.equal(rest(fx, 'payroll_wagetype_set', { number: '2400', qstCategory: 'XX', idempotencyKey: 'l2-qst' }).body.error, 'qst_code_unknown');
  assert.equal(rest(fx, 'payroll_wagetype_set', { number: '2400', qstCategory: 'ME', idempotencyKey: 'l2-qst-6' }).body.error, 'qst_code_unknown');
  assert.equal(rest(fx, 'payroll_wagetype_set', { number: '9999', name: 'X', idempotencyKey: 'l2-unk' }).body.error, 'wagetype_unknown');
  // US-Q04.31 (slice L3): the list names pension contracts the company has entered.
  const plan = (n) => ok(rest(fx, 'payroll_insurer_set', { record: 'contract', kind: 'bvg', name: `Muster Vorsorge ${n}`, validFrom: '2026-01-01', idempotencyKey: `l2-bvg-${n}` }));
  const [a, b] = [plan(1), plan(2)];
  assert.equal(rest(fx, 'payroll_wagetype_set', { number: '2000', bvg: ['bvg-a'], idempotencyKey: 'l2-flag-unknown' }).body.error, 'insurer_unknown');
  const flag = ok(rest(fx, 'payroll_wagetype_set', { number: '2000', flags: { qst: false }, bvg: [a.contractId, b.contractId], idempotencyKey: 'l2-flag' }));
  assert.deepEqual([flag.wagetype.version, flag.wagetype.flags.qst, flag.wagetype.bvg], [2, false, [a.contractId, b.contractId].sort()]);
  assert.equal(rest(fx, 'payroll_insurer_set', { record: 'contract', replaces: a.insurerRowId, withdraw: true, reason: 'Doppelt', idempotencyKey: 'l2-bvg-back' }).body.error, 'insurer_in_use');
  // A value of the wrong kind is a named refusal, never an unexpected error.
  const refusal = (verb, input) => { const { body } = rest(fx, verb, { idempotencyKey: `l2-kind-${verb}`, ...input }); return [body.error, body.field]; };
  assert.deepEqual(refusal('payroll_wagetype_set', { number: '2000', runKind: {} }), ['invalid_input', 'runKind']);
  assert.deepEqual(refusal('payroll_statutory_set', { key: 'ahv.rate_total_pct', year: 2026, value: '8.8', note: 'Beispiel', source: true }), ['invalid_input', 'source']);
  // A pattern reads a number or a list as its text: the kind is asked first, so the row holds what the answer says.
  for (const laZiffer of [3, ['1']]) assert.deepEqual(refusal('payroll_wagetype_set', { number: '2200', laZiffer }), ['invalid_input', 'laZiffer']);
  assert.deepEqual(refusal('payroll_statutory_set', { key: 'ahv.rate_total_pct', year: 2026, value: '8.8', note: 'Beispiel', canton: ['ZH'] }), ['invalid_input', 'canton']);
  const same = ok(rest(fx, 'payroll_wagetype_set', { number: '2000', flags: { qst: false }, idempotencyKey: 'l2-flag-same' }));
  assert.equal(same.unchanged, true);
});

// --- The statutory table (US-Q04.26, .44) -------------------------------------------------------------------------------

test('L2 statutory table: every shipped row cites its source; a dated override beats the shipped value from its day; a missing year is statutory_value_missing', (t) => {
  const { fx } = fileFixture(t);
  const listed = ok(rest(fx, 'list_payroll_statutory', {}));
  for (const v of listed.values) {
    assert.match(v.shipped.source, /^https:\/\//, v.key);
    assert.ok(v.shipped.stand.length > 0 && ['2026-12-18', '2026-12-20', '2026-12-23'].includes(v.shipped.fetched), v.key);
  }
  const ahv = (asOf) => ok(rest(fx, 'list_payroll_statutory', { key: 'ahv.rate_total_pct', year: 2026, asOf })).values[0];
  assert.deepEqual([ahv().value, ahv().origin], ['8.7', 'shipped']);
  ok(rest(fx, 'payroll_statutory_set', { key: 'ahv.rate_total_pct', year: 2026, value: '8.8', validFrom: '2026-07-01', note: 'Beispiel: Änderung ab Juli', idempotencyKey: 'l2-ovr' }));
  assert.deepEqual([ahv('2026-06-30').value, ahv('2026-06-30').origin], ['8.7', 'shipped']);
  assert.deepEqual([ahv('2026-07-01').value, ahv('2026-07-01').origin], ['8.8', 'override']);
  assert.equal(ahv('2026-07-01').shipped.value, '8.7', 'the shipped value stays visible beside the override');
  const missing = ok(rest(fx, 'list_payroll_statutory', { year: 2031 }));
  assert.deepEqual([missing.missing.code, missing.missing.year], ['statutory_value_missing', 2031]);
  assert.deepEqual(missing.missing.keys, missing.values.map((v) => v.key), 'every known key is listed, none with a value');
  assert.ok(missing.values.every((v) => v.value === null && v.shipped === null && v.unit !== null));
  // A key without a value for the year is there to be filled in, and leaves `missing` once it is.
  const car = () => ok(rest(fx, 'list_payroll_statutory', { key: 'in_kind.car_pct_month', year: 2027 }));
  assert.deepEqual([car().values[0].value, car().values[0].unit, car().missing.key], [null, 'pct', 'in_kind.car_pct_month']);
  ok(rest(fx, 'payroll_statutory_set', { key: 'in_kind.car_pct_month', year: 2027, value: '0.9', note: 'Beispielwert', idempotencyKey: 'l2-iv' }));
  assert.deepEqual([car().values[0].value, car().missing], ['0.9', undefined]);
  assert.equal(rest(fx, 'payroll_statutory_set', { key: 'ahv.rate_total_pct', year: 2026, value: '8.8', note: ' ', idempotencyKey: 'l2-no-note' }).body.error, 'invalid_input');
  assert.equal(rest(fx, 'payroll_statutory_set', { key: 'erfunden.key', year: 2026, value: '1', note: 'x', idempotencyKey: 'l2-bad-key' }).body.error, 'invalid_input');
});

test('L2 in kind (US-Q04.26): the company car share is 0.9 % of the price, at least CHF 150; a price of zero is invalid_amount', () => {
  const rates = { pct: '0.9', minMonth: '150', minPrice: '16667' };
  assert.equal(companyCarMonthlyMinor(rates, 4_000_000).amountMinor, 36_000);
  assert.equal(companyCarMonthlyMinor(rates, 1_000_000).amountMinor, 15_000);
  assert.equal(companyCarMonthlyMinor(rates, 0).error, 'invalid_amount');
});

// --- The setting -------------------------------------------------------------------------------------------------------

test('L2 payroll.shadow_in_backup: never narrows for anyone who owns the key; widening back needs hr.payroll and hr.sensitive', (t) => {
  const { fx } = fileFixture(t);
  ok(rest(fx, 'settings_set', { key: 'payroll.shadow_in_backup', value: 'never', idempotencyKey: 'l2-sib-never' }));
  ok(rest(fx, 'settings_set', { key: 'payroll.shadow_in_backup', value: 'with_payroll_right', idempotencyKey: 'l2-sib-back' }));

  // A person who owns the key but lacks one of the two rights may set never, and may not take it back by any door.
  ok(rest(fx, 'invite_member', { email: 'k.b@muster.example', role: 'viewer', idempotencyKey: 'l2-sib-provision' }));
  const base = ['manage_settings', 'read_members', 'read_master_data', 'post'];
  const role = (name, capabilities) => ok(rest(fx, 'define_role', { name, capabilities, idempotencyKey: `l2-sib-${name}` })).roleId;
  const roles = { 'hr.payroll': role('OhneLohn', [...base, 'hr.sensitive']), 'hr.sensitive': role('OhneSensibel', [...base, 'hr.payroll']) };
  const studio = fx.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get().id;
  const sit = (roleId) => fixtureDb(fx.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(roleId, fx.workspaceId, studio);
  for (const [missing, roleId] of Object.entries(roles)) {
    sit(roleId);
    ok(rest(fx, 'settings_set', { key: 'payroll.shadow_in_backup', value: 'never', idempotencyKey: `l2-sib-n-${missing}` }));
    for (const [verb, input] of [['settings_set', { value: 'with_payroll_right' }], ['settings_reset', {}]]) {
      const res = rest(fx, verb, { key: 'payroll.shadow_in_backup', ...input, idempotencyKey: `l2-sib-w-${verb}-${missing}` });
      assert.equal(res.body.error, 'setting_locked', `${verb} without ${missing}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.needs, missing);
    }
    const stored = fx.db.prepare("SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = 'payroll.shadow_in_backup'").get(fx.workspaceId);
    assert.equal(stored.value_json, '"never"');
  }
});


// R-L46 (mutant 11 restated): the registry door's own refusal. `action.run` under the agent seat never passes the
// transport seam (`planGoverned`), so no agent row is written: a `person_only` here can only come from the door.
test('L2 the registry door refuses a governed seat on every shadow write by itself, without the transport seam', (t) => {
  const { fx, dir } = fileFixture(t);
  const agent = { ...fx.deps, actor: 'agent' };
  const before = tableChecksums(fx.db);
  const writes = Object.entries(SHADOW_VERB_INPUTS).filter(([verb]) => getAction(verb).kind === 'write');
  assert.ok(writes.length >= 3);
  for (const [verb, make] of writes) {
    const res = getAction(verb).run(agent, { workspaceId: fx.workspaceId, ...make(fx) });
    assert.equal(res.ok, false, verb);
    assert.equal(res.error, 'person_only', `${verb}: ${JSON.stringify(res)}`);
    assert.equal(res.verb, verb);
  }
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM agent_call').get().n, 0, 'the transport seam never ran: the door refused');
  assert.ok(!readdirSync(dir).some((f) => f.includes('payroll-shadow')), 'nothing reached the shadow file');
  assert.deepEqual(checksumDiff(before, tableChecksums(fx.db)), []);
});

// --- r13 LOW N2: the live realm's legs (R-L44: a test book made effective `inhouse` by the one helper) ---------------

test('L2 the live realm (r13 N2): on a book made effective inhouse by its switch record, a catalogue write lands in the live table of the book and no shadow file is made', (t) => {
  const { fx, dir } = fileFixture(t);
  storeInhouse(fx);
  recordPromotion(fx.db, fx.workspaceId);
  const written = ok(rest(fx, 'payroll_wagetype_set', { number: '1000', name: 'Monatslohn Live', idempotencyKey: 'l2-live-wt' }));
  assert.equal(written.realm, 'live');
  const live = fx.db.prepare("SELECT name FROM payroll_wagetypes WHERE workspace_id = ? AND number = '1000' ORDER BY rowid DESC LIMIT 1").get(fx.workspaceId);
  assert.equal(live?.name, 'Monatslohn Live', 'the row is in the book');
  assert.ok(!readdirSync(dir).some((f) => f.includes('payroll-shadow')), 'no shadow file under the live realm');
  const listed = ok(rest(fx, 'list_payroll_wagetypes', {}));
  assert.ok(listed.wagetypes.some((w) => w.number === '1000' && w.name === 'Monatslohn Live'));
  ok(rest(fx, 'payroll_statutory_set', SHADOW_VERB_INPUTS.payroll_statutory_set(fx)));
  assert.ok(fx.db.prepare('SELECT COUNT(*) AS n FROM payroll_statutory_values WHERE workspace_id = ?').get(fx.workspaceId).n >= 1);
});

// --- r13 LOW N6: the switch record's table is created in tests only by the one helper ---------------------------------

test('L2 census (r13 N6): under test/ only promotions-support.mjs creates the switch record table or imports its DDL constant', () => {
  const ddlName = ['PAYROLL', 'PROMOTIONS', 'DDL'].join('_');
  const createRe = new RegExp(`CREATE\\s+TABLE\\s+(IF\\s+NOT\\s+EXISTS\\s+)?["\\x60]?${['payroll', 'promotions'].join('_')}["\\x60]?\\s*\\(`, 'i');
  const walk = (d) => listDir(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : /\.(mjs|js|ts|cjs)$/.test(e.name) ? [join(d, e.name)] : []));
  const root = join(import.meta.dirname, '..');
  const hits = walk(root)
    .filter((f) => {
      const text = readText(f, 'utf8');
      // Executing the engine's DDL needs it imported (or a CREATE TABLE of its own); naming it in a census is neither.
      const imported = new RegExp(`import\\s*\\{[^}]*\\b${ddlName}\\b[^}]*\\}\\s*from`).test(text);
      return imported || createRe.test(text);
    })
    .map((f) => f.slice(root.length + 1));
  assert.deepEqual(hits, ['payroll/promotions-support.mjs']);
});

test('G04 §0d: what changed since a backup says that the payroll test file is not compared, to a seat with both rights only', (t) => {
  const { fx, dir, path } = fileFixture(t);
  fx.deps.backupDir = join(dir, 'backups');
  const { backupId } = ok(rest(fx, 'create_backup', { idempotencyKey: 'l2-since-b' }));
  const said = () => ok(rest(fx, 'backup_changes', { backupId })).notCompared;
  assert.deepEqual(said(), [], 'no such file');
  writeFileSync(shadowPathOf(path, fx.workspaceId), '');
  assert.deepEqual(said(), ['inhouse_payroll']);
  ok(rest(fx, 'invite_member', { email: 'k.b@muster.example', role: 'viewer', idempotencyKey: 'l2-since-i' }));
  const studio = fx.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get().id;
  const base = ['manage_data_export', 'manage_members', 'read_books'];
  for (const [name, more, expected] of [['Beide', ['hr.payroll', 'hr.sensitive'], ['inhouse_payroll']], ['OhneLohn', ['hr.sensitive'], []], ['OhneSensibel', ['hr.payroll'], []]]) {
    const { roleId } = ok(rest(fx, 'define_role', { name, capabilities: [...base, ...more], idempotencyKey: `l2-since-${name}` }));
    fixtureDb(fx.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(roleId, fx.workspaceId, studio);
    assert.deepEqual(said(), expected, name);
  }
});
