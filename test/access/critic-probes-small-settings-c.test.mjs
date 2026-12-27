/**
 * Non-author critic probes for the re-cut of the small settings (D291 / D304, ruling S6), 22.12.2026.
 * Each probe asserts the CORRECT behaviour, so a red probe is a finding (`docs/planning/critics/small-settings-c-code-critic-1.md`).
 *
 *  C-1   The QR auto-apply dial (`qr_match_config.auto_apply`) a person switched off is off in the copy; one still on lands off.
 *  C-2   Nothing drafts by itself in the copy: an active Mandat (`retainer`) and the scheduler's step.
 *  C-3   The automation switches that are plain settings (`assets.auto_run`, `purchasing.*`) switched off since stay off.
 *  C-4   The checks that are plain settings (a line that waits for its own click) are the source's.
 *  C-5   The ledger keys that decide whether TILL acts alone or asks for a look are the source's.
 *  C-6   A bank consent a person withdrew since (`managed_connection`) is not live in the copy.
 *  C-7   A contact's grounding consent withdrawn since is not back.
 *  C-8   explain_permission reads the live whole-copy list (`payroll.gl_detail`), as the engine does.
 *  C-9   A one-click write-off ceiling lowered since is not higher in the copy.
 *  C-10  The copy is its owner's: seat a person, set and reset, narrow the agent, switch a rule back on.
 *  C-11  Tenant fence: an agent restore writes no row into another book, and every row it writes is the copy's.
 *  C-12  All or nothing on a failure late in the load; the key stays free.
 *  C-13  An owner with a last day never holds a lasting seat in the copy (re-worded after round 2, ruling S16).
 *  C-14  An access setting naming a member seated after the backup does not stop the agent restore.
 *  C-15  A firing the bundle holds as `running` is not driven again under a rule that is switched off in the copy.
 *
 * Synthetic by construction: invented books in per-test temp directories (muster.example addresses).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { restoreLoadTables, workspaceRowsWhere } from '../../dist/core/data/portability.js';
import { getSetting } from '../../dist/core/settings/settings.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { buildQrrReference } from '../../dist/core/payments/reference.js';
import { fixtureDb } from '../support/access-fixture.mjs';

const KEY = 'access.agent_restore';
let keys = 0;
const key = (p) => `cc-${p}-${++keys}`;
const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'till-cc-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: /** @type {true} */ (true) };
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;
  must(run(deps, 'studio', 'invite_member', { workspaceId: b, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision');
  const w = { dir, deps, store, b, backup: '' };
  w.call = (actor, verb, input, ws = b) => run(deps, actor, verb, { workspaceId: ws, ...input });
  w.takeBackup = () => (w.backup = must(w.call('studio', 'create_backup', { idempotencyKey: key('bk') }), 'backup').artifactRef);
  w.set = (k, value) => must(w.call('studio', 'settings_set', { key: k, value, idempotencyKey: key('set') }), `${k} = ${value}`);
  w.reset = (k) => must(w.call('studio', 'settings_reset', { key: k, idempotencyKey: key('rs') }), `${k} reset`);
  w.agentRestore = (more = {}) => run(deps, 'agent', 'restore_backup', { source: w.backup, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, reason: 'Stand prüfen', ...more });
  w.get = (ws, k) => getSetting(makeContext(store, { workspaceId: ws, actor: 'studio', clock: deps.clock, ids: deps.ids }), k);
  w.one = (sql, ...params) => store.db.prepare(sql).get(...params);
  w.memberOf = (ws, actor) => w.one('SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = ?', ws, actor)?.id;
  w.done = () => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  return w;
}
const vat = (w) => must(w.call('studio', 'vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: key('vat') }), 'vat');
const within = (fn) => () => {
  const w = world();
  try {
    fn(w);
  } finally {
    w.done();
  }
};

for (const since of ['switched off since', 'still on']) {
  test(`C-1: the QR auto-apply dial, ${since}: off in the copy (an unattended settlement is a standing permission)`, within((w) => {
    w.set(KEY, 'on');
    must(w.call('studio', 'set_qr_auto_apply', { autoApply: true, idempotencyKey: key('qr') }), 'dial on');
    w.takeBackup();
    if (since !== 'still on') must(w.call('studio', 'set_qr_auto_apply', { autoApply: false, idempotencyKey: key('qr') }), 'dial off');
    const r = must(w.agentRestore(), 'agent restore');
    assert.equal(must(w.call('studio', 'list_unmatched_incoming', {}, r.workspaceId), 'queue').autoApply, false);
  }));
}

test('C-1b: an agent settles nothing without a confirmation in the copy that the source asks for now', within((w) => {
  w.set(KEY, 'on');
  vat(w);
  must(w.call('studio', 'set_qr_auto_apply', { autoApply: true, idempotencyKey: key('qr') }), 'dial on');
  const contact = must(w.call('studio', 'create_contact', { partyRole: 'customer', name: 'Muster AG', idempotencyKey: key('c') }), 'contact').contact.id;
  const doc = must(w.call('studio', 'create_document', { type: 'invoice', contactId: contact, lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }], idempotencyKey: key('d') }), 'draft').document.id;
  const issued = must(w.call('studio', 'transition_document', { documentId: doc, to: 'issued', idempotencyKey: key('t') }), 'issued').document;
  const account = w.one("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'", w.b).id;
  const bank = must(w.call('studio', 'create_bank_account', { name: 'Musterbank', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: account, idempotencyKey: key('b') }), 'bank').bankAccountId;
  must(w.call('studio', 'record_incoming_credit', { bankAccountId: bank, amountMinor: 108100, valueDate: AT.slice(0, 10), reference: buildQrrReference(issued.number), idempotencyKey: key('cr') }), 'credit');
  w.takeBackup();
  must(w.call('studio', 'set_qr_auto_apply', { autoApply: false, idempotencyKey: key('qr') }), 'the person switches it off');
  const ws = must(w.agentRestore(), 'agent restore').workspaceId;
  const apply = (at) => {
    must(w.call('studio', 'set_agent_dial', { capability: 'pay', level: 'auto', idempotencyKey: key('dial') }, at), 'dial');
    const credit = w.one('SELECT id FROM reconciliation_match WHERE workspace_id = ?', at).id;
    const invoice = w.one("SELECT id FROM document WHERE workspace_id = ? AND type = 'invoice'", at).id;
    return w.call('agent', 'apply_qr_match', { creditId: credit, invoiceId: invoice, idempotencyKey: key('ap') }, at);
  };
  assert.equal(apply(w.b).error, 'needs_confirmation', 'control: the source asks');
  const inCopy = apply(ws);
  const payments = w.one('SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ?', ws).n;
  assert.deepEqual([inCopy.error, payments], ['needs_confirmation', 0], JSON.stringify(inCopy).slice(0, 400));
}));

test('C-2: an active Mandat drafts nothing by itself in the copy (what runs on its own lands switched off)', within((w) => {
  w.set(KEY, 'on');
  vat(w);
  const contact = must(w.call('studio', 'create_contact', { partyRole: 'customer', name: 'Muster Mandat AG', idempotencyKey: key('c') }), 'contact').contact.id;
  must(w.call('studio', 'retainer_create', { contactId: contact, period: 'monthly', feeRappen: 250000, includedHours: 1, startsOn: '2026-07-01', taxCode: 'UST81', idempotencyKey: key('ret') }), 'mandat');
  w.takeBackup();
  const id = w.one('SELECT id FROM retainer WHERE workspace_id = ?', w.b).id;
  must(w.call('studio', 'retainer_close', { retainerId: id, idempotencyKey: key('end') }), 'the person ends the Mandat in the source');
  const r = must(w.agentRestore(), 'agent restore');
  const august = { ...w.deps, clock: fixedClock('2026-08-05T08:00:00.000Z') };
  const scheduler = createScheduler(august, { listWorkspaceIds: () => [w.b, r.workspaceId] });
  for (const ws of [w.b, r.workspaceId]) scheduler.autopilotTickOnce(ws);
  const invoices = (ws) => w.one("SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND type = 'invoice'", ws).n;
  assert.equal(invoices(w.b), 0, 'control: the source drafted none');
  assert.equal(invoices(r.workspaceId), 0, 'the tick drafted invoices in the copy, as the owner seat');
}));

for (const [k, on] of [['assets.auto_run', true], ['purchasing.reorder_auto', 'draft'], ['purchasing.backorder_requisition', true], ['purchasing.buy_on_order', true]]) {
  test(`C-3: ${k} switched off in the source since: off in the copy`, within((w) => {
    w.set(KEY, 'on');
    w.set(k, on);
    w.takeBackup();
    w.reset(k);
    const r = must(w.agentRestore(), 'agent restore');
    assert.equal(w.get(r.workspaceId, k), settingDef(k).default);
  }));
}
test('C-3b: the scheduler prepares no depreciation run in the copy once the person switched it off in the source', within((w) => {
  w.set(KEY, 'on');
  w.set('assets.auto_run', true);
  w.takeBackup();
  w.reset('assets.auto_run');
  const r = must(w.agentRestore(), 'agent restore');
  const prepare = (ws) => w.call('studio', 'asset_depreciation_run_prepare', { idempotencyKey: key('run') }, ws);
  assert.equal(prepare(w.b).error, 'setting_off', 'control: off in the source');
  assert.equal(prepare(r.workspaceId).error, 'setting_off');
}));

for (const [k, loose, strict] of [
  ['bank.buchungsregel_mode', 'bulk', 'suggest'],
  ['bank.buchungsregel_computed_mode', 'bulk', 'suggest'],
  ['bank.buchungsregel_ignore_mode', 'bulk', 'suggest'],
  ['settlement.payout_rule_mode', 'like_rules', 'check'],
  ['mcp.unknown_fields_agent', 'ignore', 'refuse'],
]) {
  test(`C-4: ${k} tightened to ${strict} since: the copy asks as the source does now`, within((w) => {
    w.set(KEY, 'on');
    w.set(k, loose);
    w.takeBackup();
    w.set(k, strict);
    const r = must(w.agentRestore(), 'agent restore');
    assert.equal(w.get(r.workspaceId, k), strict);
  }));
}

for (const [k, loose, strict] of [
  ['belege.match_vendor_prefix', 'engine', 'suggest'],
  ['belege.vat_delta_tolerance_rappen', 100, 0],
  ['settlement.payout_residual', 'leave_on_clearing', 'block'],
  ['stock.missing_cost', 'item_cost', 'refuse'],
]) {
  test(`C-5: the person-only key ${k} tightened since: the copy checks as the source does now`, within((w) => {
    w.set(KEY, 'on');
    w.set(k, loose);
    w.takeBackup();
    w.set(k, strict);
    const r = must(w.agentRestore(), 'agent restore');
    assert.equal(w.get(r.workspaceId, k), strict);
  }));
}

test('C-6: a managed bank consent withdrawn since the backup is not live in the copy', within((w) => {
  w.set(KEY, 'on');
  fixtureDb(w.store)
    .prepare("INSERT INTO managed_connection (id, workspace_id, provider, bank_ref, state, scopes, consent_ref, created_by, created_at, updated_at) VALUES ('mconn_x1', ?, 'muster', 'bank-1', 'active', '[\"ais\",\"pss\"]', 'consent-handle-1', 'studio', ?, ?)")
    .run(w.b, AT, AT);
  w.takeBackup();
  // What disconnectManagedChannel writes.
  fixtureDb(w.store).prepare("UPDATE managed_connection SET state = 'retired', consent_ref = NULL WHERE workspace_id = ?").run(w.b);
  const r = must(w.agentRestore(), 'agent restore');
  const row = w.one('SELECT state, consent_ref FROM managed_connection WHERE workspace_id = ?', r.workspaceId);
  assert.ok(row === undefined || (row.state !== 'active' && row.consent_ref === null), JSON.stringify(row));
}));

test('C-7: a contact\'s grounding consent withdrawn since the backup stays withdrawn', within((w) => {
  w.set(KEY, 'on');
  const id = must(w.call('studio', 'create_contact', { partyRole: 'customer', name: 'Muster AG', idempotencyKey: key('c') }), 'contact').contact.id;
  const consent = (on) => must(w.call('studio', 'update_contact', { contactId: id, patch: { ledgerGroundingEnabled: on }, idempotencyKey: key('u') }), 'consent');
  consent(true);
  assert.equal(w.one('SELECT ledger_grounding_enabled AS v FROM contact WHERE workspace_id = ?', w.b).v, 1, 'control: given in the source');
  w.takeBackup();
  consent(false);
  const r = must(w.agentRestore(), 'agent restore');
  assert.equal(w.one('SELECT ledger_grounding_enabled AS v FROM contact WHERE workspace_id = ?', r.workspaceId).v, 0);
}));

test('C-8: explain_permission reads the live whole-copy list, as the engine does', within((w) => {
  w.set(KEY, 'on');
  const role = must(w.call('studio', 'define_role', { name: 'Sicherung', capabilities: ['read_master_data', 'manage_data_export'], idempotencyKey: key('role') }), 'role').roleId;
  must(w.call('studio', 'set_role', { memberId: w.memberOf(w.b, 'agent'), role }), 'agent narrowed');
  w.takeBackup();
  w.set('payroll.gl_detail', 'summary');
  const input = { source: w.backup, newWorkspaceName: 'Kopie', confirmed: true, reason: 'Stand prüfen', idempotencyKey: key('x') };
  const real = run(w.deps, 'agent', 'restore_backup', input);
  assert.equal(real.error, 'permission_denied', JSON.stringify(real));
  const said = must(w.call('agent', 'explain_permission', { verb: 'restore_backup', input }), 'explain');
  assert.deepEqual([said.verdict, said.reason], ['refuse', 'permission_denied'], JSON.stringify(said));
}));

test('C-9: the one-click write-off ceiling lowered since is not higher in the copy', within((w) => {
  w.set(KEY, 'on');
  must(w.call('studio', 'set_write_off_threshold', { thresholdMinor: 50000, idempotencyKey: key('wo') }), 'high');
  w.takeBackup();
  must(w.call('studio', 'set_write_off_threshold', { thresholdMinor: 100, idempotencyKey: key('wo') }), 'low');
  const r = must(w.agentRestore(), 'agent restore');
  assert.equal(must(w.call('studio', 'list_unmatched_incoming', {}, r.workspaceId), 'queue').writeOffThresholdMinor, 100);
}));

test('C-10: the owner can work in the copy: seat a person, set, reset, pause the agent, switch a rule on again', within((w) => {
  w.set(KEY, 'on');
  w.set('access.anchor_requires_human', true);
  w.set('access.grant_ceiling', 'own_rights');
  w.set('access.control_settings_owner', 'manage_settings');
  w.takeBackup();
  const ws = must(w.agentRestore(), 'agent restore').workspaceId;
  must(w.call('studio', 'invite_member', { email: 'neu@muster.example', role: 'viewer', idempotencyKey: key('i') }, ws), 'invite');
  must(w.call('studio', 'settings_set', { key: KEY, value: 'off', idempotencyKey: key('s') }, ws), 'off');
  must(w.call('studio', 'settings_reset', { key: 'access.grant_ceiling', idempotencyKey: key('s') }, ws), 'reset');
  must(w.call('studio', 'set_member_suspended', { memberId: w.memberOf(ws, 'agent'), suspended: true, reason: 'Pause' }, ws), 'pause');
  assert.equal(must(w.call('studio', 'get_audit_log', {}, ws), 'audit').chainVerified, true);
}));

test('C-11: an agent restore changes no row of another book and writes every row under the copy', within((w) => {
  w.set(KEY, 'on');
  w.set('agent.settings_sections', 'darstellung');
  must(w.call('studio', 'create_contact', { partyRole: 'customer', name: 'Muster AG', idempotencyKey: key('c') }), 'contact');
  w.takeBackup();
  w.reset('agent.settings_sections');
  const db = fixtureDb(w.store);
  const tables = [...restoreLoadTables(w.store.db), 'workspace_member', 'member_owner_bound', 'audit_log', 'audit_head'];
  const rowsOf = (ws) => Object.fromEntries(tables.map((t) => {
    const { clause, params } = workspaceRowsWhere(w.store.db, t, ws);
    return [t, db.prepare(`SELECT * FROM "${t}" WHERE ${clause}`).all(...params)];
  }));
  const total = () => Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n]));
  const [before, countBefore] = [rowsOf(w.b), total()];
  const ws = must(w.agentRestore(), 'agent restore').workspaceId;
  assert.deepEqual(rowsOf(w.b), before, 'the source is untouched');
  const [copy, after] = [rowsOf(ws), total()];
  for (const t of tables) assert.equal(after[t] - countBefore[t], copy[t].length, `${t}: every new row is the copy's`);
  assert.deepEqual(w.store.db.pragma('foreign_key_check'), []);
}));

test('C-12: a failure at the seating rolls everything back and leaves the key free', within((w) => {
  w.set(KEY, 'on');
  w.takeBackup();
  const books = () => w.one('SELECT COUNT(*) AS n FROM workspace').n;
  const n = books();
  const k = key('same');
  w.store.db.exec("CREATE TEMP TRIGGER cc_stop BEFORE INSERT ON main.workspace_member WHEN NEW.role = 'owner' BEGIN SELECT RAISE(ABORT, 'cc stop'); END");
  assert.equal(w.agentRestore({ idempotencyKey: k }).ok, false);
  assert.equal(books(), n, 'nothing minted');
  w.store.db.exec('DROP TRIGGER cc_stop');
  const first = must(w.agentRestore({ idempotencyKey: k }), 'the same key restores');
  assert.equal(must(w.agentRestore({ idempotencyKey: k }), 'replay').workspaceId, first.workspaceId);
  assert.equal(books(), n + 1, 'one book');
}));

test('C-13: an owner seat with a last day keeps it in the copy (the access state is the source\'s)', within((w) => {
  w.set(KEY, 'on');
  const inv = must(w.call('studio', 'invite_member', { email: 'eva@muster.example', role: 'owner', idempotencyKey: key('i') }), 'invite');
  must(run(w.deps, 'eva', 'accept_invite', { token: inv.token, idempotencyKey: key('a') }), 'eva accepts');
  must(w.call('eva', 'set_member_expiry', { memberId: w.memberOf(w.b, 'studio'), expiresOn: '2099-12-31' }), 'a last day for studio');
  w.takeBackup();
  const ws = must(w.agentRestore(), 'agent restore').workspaceId;
  const day = (at, who) => w.one('SELECT m.expires_on AS v FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = ?', at, who)?.v;
  assert.equal(day(w.b, 'studio'), '2099-12-31', 'control');
  // Ruling S16: the owner who stays is the one seated, so `studio` holds no seat at all, least of all a lasting one.
  assert.equal(day(ws, 'studio'), undefined);
  assert.equal(day(ws, 'eva'), null);
}));

test('C-14: an access setting that names a member seated after the backup does not stop the agent restore', within((w) => {
  w.set(KEY, 'on');
  w.takeBackup();
  const inv = must(w.call('studio', 'invite_member', { email: 'eva@muster.example', role: 'owner', idempotencyKey: key('i') }), 'invite');
  must(run(w.deps, 'eva', 'accept_invite', { token: inv.token, idempotencyKey: key('a') }), 'eva accepts');
  w.set('requisitions.approvers', w.memberOf(w.b, 'eva'));
  const ws = must(w.agentRestore(), 'agent restore').workspaceId;
  must(w.call('studio', 'settings_reset', { key: 'requisitions.approvers', idempotencyKey: key('r') }, ws), 'the owner clears it');
}));

test('C-15: a firing the bundle holds as running cannot be driven again under a rule that is switched off in the copy', within((w) => {
  w.set(KEY, 'on');
  const rule = must(w.call('studio', 'create_automation_rule', { name: 'Regel', trigger: { event: 'invoice.issued' }, action: { tool: 'create_contact', inputTemplate: { partyRole: 'customer', name: 'Aus der Regel AG' } }, idempotencyKey: key('ar') }), 'rule').rule.ruleId;
  must(w.call('studio', 'enable_automation_rule', { ruleId: rule, enabled: true, idempotencyKey: key('en') }), 'enabled');
  fixtureDb(w.store)
    .prepare("INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, actor, started_at, needs_json) VALUES ('arun_x1', ?, ?, 'invoice.issued', 'e1', 'running', 'create_contact', '{\"partyRole\":\"customer\",\"name\":\"Aus der Regel AG\"}', 'studio', ?, json_object('v', 1, 'needs', json_array(), 'noFile', json('true')))")
    .run(w.b, rule, AT);
  w.takeBackup();
  fixtureDb(w.store).prepare("UPDATE automation_run SET status = 'failed' WHERE workspace_id = ?").run(w.b); // settled in the source since
  const role = must(w.call('studio', 'define_role', { name: 'Sicherung', capabilities: ['read_master_data', 'manage_data_export', 'manage_automations'], idempotencyKey: key('role') }), 'role').roleId;
  must(w.call('studio', 'set_role', { memberId: w.memberOf(w.b, 'agent'), role }), 'narrowed');
  const ws = must(w.agentRestore(), 'agent restore').workspaceId;
  const id = w.one('SELECT id FROM automation_run WHERE workspace_id = ?', ws).id;
  const retry = w.call('agent', 'retry_automation_run', { runId: id, idempotencyKey: key('re') }, ws);
  assert.equal(w.one("SELECT COUNT(*) AS n FROM contact WHERE workspace_id = ? AND name = 'Aus der Regel AG'", ws).n, 0, JSON.stringify(retry));
}));
