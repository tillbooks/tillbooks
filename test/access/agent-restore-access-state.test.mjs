/**
 * Ruling S6 (the re-cut of S1, `lane-rulings/access.md` "Small settings"): an agent restore takes the LEDGER from the
 * bundle and the ACCESS STATE from the live source book at restore time (`src/core/access/accessState.ts`,
 * `AgentRestoreRows` in `src/core/data/portability.ts`). The author's tests; a non-author critic reviews them.
 *
 *  S6-1  Every setting of the source is in the copy as it stands now, and none of the bundle's: narrowed since, widened
 *        since, set since, reset since. The invariant is compared over ALL rows, not key by key (ruling S14).
 *  S6-2  The one exception, a `runtime` key (a start number, the bank account per currency) or the stock account, stays the bundle's.
 *  S6-3  Roles, blocks and role bounds are the source's whole: a role only the bundle knows is not in the copy.
 *  S6-4  A standing permission lands switched off, each kind; what was already off keeps its row; the answer counts them.
 *  S6-5  Each replaced setting has one history row and one chain row, and the chain verifies.
 *  S6-6  What an owner bounded for the agent in the source binds it in the copy.
 *  S6-7  A book whose root is in ANOTHER ledger: the access state is that ledger's, never this one's (L3-2).
 *  S6-8  The seating judge: a person, a governed owner, a provisioned book are each refused (L3-4).
 *  S6-9  A person's restore is unchanged: the bundle's settings, roles and standing permissions as they were (D278).
 *  S6-10 No list: the only keys that stay the bundle's are the ones the registry marks `runtime` or `ofTheBooks`, pinned by name.
 *  S6-12 The one owner seated: one without a last day whenever the book has one (S16), else the one there is, to that day.
 *  S6-13 Every settings table of the schema is the source's or named with its reason (S17).
 *  S6-14 The answer names the settings the source replaced, never one that is unchanged.
 *  S6-11 The approval rules in force in the source are the copy's; a source ledger this runtime cannot read refuses.
 *
 * Synthetic by construction: invented books in per-test temp directories (muster.example addresses).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { capabilityFor } from '../../dist/core/access/capability.js';
import { CAPABILITY_IDS } from '../../dist/core/access/capabilities.js';
import { ACCESS_STATE_TABLES, STAYS_THE_BUNDLES, isAccessStateSetting } from '../../dist/core/access/accessState.js';
import { AUTOMATION_SCHEDULER_SETTING } from '../../dist/core/automation/schedulerSwitch.js';
import { judgeAccessChange } from '../../dist/core/access/accessWrite.js';
import { SETTINGS } from '../../dist/core/settings/registry.js';
import { restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

const KEY = 'access.agent_restore';
let keys = 0;
const key = (p) => `s6-${p}-${++keys}`;
const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'till-s6-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: /** @type {true} */ (true) };
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;
  must(run(deps, 'studio', 'invite_member', { workspaceId: b, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision');
  const w = { dir, deps, store, b, backup: '' };
  w.takeBackup = () => (w.backup = must(run(deps, 'studio', 'create_backup', { workspaceId: b, idempotencyKey: key('bk') }), 'backup').artifactRef);
  w.set = (k, value) => must(run(deps, 'studio', 'settings_set', { workspaceId: b, key: k, value, idempotencyKey: key('set') }), `${k} = ${value}`);
  w.reset = (k) => must(run(deps, 'studio', 'settings_reset', { workspaceId: b, key: k, idempotencyKey: key('rs') }), `${k} reset`);
  w.agentRestore = () => run(deps, 'agent', 'restore_backup', { source: w.backup, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, reason: 'Stand prüfen' });
  w.personRestore = () =>
    run({ ...deps, identitySource: 'local_client', localFiles: { home: dir } }, 'studio', 'restore_backup', { source: w.backup, newWorkspaceName: `Kopie ${++keys}`, confirmed: true });
  w.settings = (ws, db = store.db) =>
    Object.fromEntries(db.prepare('SELECT key, value_json, updated_by FROM workspace_setting WHERE workspace_id = ? ORDER BY key').all(ws).map((r) => [r.key, `${r.value_json} by ${r.updated_by}`]));
  w.access = (ws, db = store.db) => Object.fromEntries(Object.entries(w.settings(ws, db)).filter(([k]) => isAccessStateSetting(k) && k !== AUTOMATION_SCHEDULER_SETTING));
  w.rights = (ws, actor) => CAPABILITY_IDS.filter((c) => capabilityFor(store, ws, actor, c));
  w.memberOf = (ws, actor) => store.db.prepare('SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = ?').get(ws, actor)?.id;
  w.role = (name, capabilities) => must(run(deps, 'studio', 'define_role', { workspaceId: b, name, capabilities, idempotencyKey: key('role') }), name).roleId;
  w.seat = (actor, role) => must(run(deps, 'studio', 'set_role', { workspaceId: b, memberId: w.memberOf(b, actor), role }), `${actor} to ${role}`);
  /** Insert one synthetic row, its NOT NULL columns without a default filled with a plain value. */
  w.fill = (table, row) => {
    const full = { id: `${table}_x${++keys}`, workspace_id: b, ...row };
    for (const c of store.db.pragma(`table_info("${table}")`)) {
      if (full[c.name] === undefined && c.notnull === 1 && c.dflt_value === null) full[c.name] = /INT/.test(c.type) ? 1 : c.name.endsWith('_json') || c.name === 'capabilities' ? '[]' : /date$|_at$/.test(c.name) ? '2026-01-01' : 'x';
    }
    const names = Object.keys(full);
    fixtureDb(store).prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => full[n]));
    return full.id;
  };
  w.done = () => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  return w;
}
/** A second ledger file with the same books, taken on a connection of its own (VACUUM refuses inside a transaction). */
function copyLedger(w, to) {
  const raw = new Database(join(w.dir, 'main', 'till.db'));
  raw.prepare('VACUUM INTO ?').run(to);
  raw.close();
}
const within = (fn) => () => {
  const w = world();
  try {
    fn(w);
  } finally {
    w.done();
  }
};

/** What an agent may do lands off in a copy (US-A24.40); `as_backup` is the way these tests pin, S6-1b the default. */
const POWERS = 'access.restore_agent_powers';

/** Open several grants and controls, back up, then move every one of them: withdrawn, tightened, loosened, new. */
function movedSinceTheBackup(w, powers = 'as_backup') {
  w.set(KEY, 'on');
  w.set(POWERS, powers);
  w.set('agent.settings_sections', 'darstellung');
  w.set('agent.decide_proposals', 'decide');
  w.set('spesen.self_approval', 'allow_with_reason');
  w.set('creditor_payments.release_by_other', 'on');
  w.takeBackup();
  w.bundleAccess = w.access(w.b);
  w.reset('agent.settings_sections'); // withdrawn
  w.reset('agent.decide_proposals');
  w.set('access.api_tokens', false); // tightened
  w.set('spesen.self_approval', 'refuse'); // no access key by name, yet a check only a person may lift
  w.reset('creditor_payments.release_by_other'); // loosened: the copy is never stricter by accident either
  w.set('access.agent_setup', 'person_only'); // new
  w.set('time.four_eyes', 'on');
}

test('S6-1: the copy holds every setting of the source as it stands now, and none of the bundle\'s', within((w) => {
  movedSinceTheBackup(w);
  const r = must(w.agentRestore(), 'agent restore');
  assert.deepEqual(w.access(r.workspaceId), w.access(w.b));
  const names = Object.keys(w.access(r.workspaceId));
  for (const k of ['access.agent_setup', 'time.four_eyes', KEY]) assert.ok(names.includes(k), k);
  for (const k of ['agent.settings_sections', 'agent.decide_proposals', 'creditor_payments.release_by_other']) assert.ok(!names.includes(k), k);
}));

test('S6-1b: by default the copy differs from the source in the powers of an agent alone', within((w) => {
  movedSinceTheBackup(w, 'off');
  w.set('agent.decide_proposals', 'decide'); // a power the source holds today
  const r = must(w.agentRestore(), 'agent restore');
  const { [KEY]: restore, 'agent.decide_proposals': decide, ...rest } = w.access(w.b);
  assert.ok(restore !== undefined && decide !== undefined, 'control: the source holds both');
  assert.deepEqual(w.access(r.workspaceId), rest);
}));

test('S6-2: what computes, dates or defaults is the source\'s too; only a runtime key stays the bundle\'s', within((w) => {
  w.set(KEY, 'on');
  w.set('payroll.rounding', 'one_rappen');
  w.set('dashboard.cash_scope', 'bank_only');
  w.set('documents.number_start.quote', 500);
  w.takeBackup();
  w.reset('payroll.rounding');
  w.reset('dashboard.cash_scope');
  w.set('payments.fees_first', 'on');
  w.set('documents.number_start.quote', 900);
  const copy = w.settings(must(w.agentRestore(), 'agent restore').workspaceId);
  assert.equal(copy['payroll.rounding'], undefined);
  assert.equal(copy['dashboard.cash_scope'], undefined);
  assert.match(copy['payments.fees_first'], /on/);
  assert.match(copy['documents.number_start.quote'], /^500 /, 'a counter of the books, not a rule');
  assert.match(copy[AUTOMATION_SCHEDULER_SETTING], /off/);
}));

test('S6-3: roles, blocks and role bounds are the source\'s whole', within((w) => {
  w.set(KEY, 'on');
  w.set('access.action_rights', 'on');
  const role = w.role('Export', ['read_master_data', 'manage_data_export', 'manage_master_data']);
  const old = w.role('Alt', ['read_books']);
  w.seat('agent', role);
  w.takeBackup();
  must(run(w.deps, 'studio', 'set_role_action_rights', { workspaceId: w.b, roleId: role, blocked: ['create_contact'] }), 'block');
  must(run(w.deps, 'studio', 'define_role', { workspaceId: w.b, roleId: role, capabilities: ['read_master_data', 'manage_data_export'], idempotencyKey: key('n') }), 'narrow');
  fixtureDb(w.store).prepare('DELETE FROM role_def WHERE workspace_id = ? AND id = ?').run(w.b, old);
  const later = w.role('Neu', ['read_books']);
  const r = must(w.agentRestore(), 'agent restore');
  for (const table of ['role_def', 'role_action_right', 'role_owner_bound']) {
    const of = (ws) => fixtureDb(w.store).prepare(`SELECT * FROM ${table} WHERE workspace_id = ? ORDER BY 1, 2, 3`).all(ws).map((x) => ({ ...x, workspace_id: '' }));
    assert.deepEqual(of(r.workspaceId), of(w.b), table);
  }
  const ids = w.store.db.prepare('SELECT id FROM role_def WHERE workspace_id = ?').all(r.workspaceId).map((x) => x.id);
  assert.ok(ids.includes(later) && !ids.includes(old), ids.join(', '));
  assert.equal(run(w.deps, 'agent', 'create_contact', { workspaceId: r.workspaceId, name: 'Muster AG', idempotencyKey: key('c') }).ok, false);
}));

/** One live and one already-off row of every standing permission. */
function standing(w) {
  const account = w.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? LIMIT 1').get(w.b).id;
  const contact = must(run(w.deps, 'studio', 'create_contact', { workspaceId: w.b, name: 'Muster AG', partyRole: 'both', idempotencyKey: key('c') }), 'contact');
  const contactId = contact.contactId ?? contact.contact?.id;
  const rule = (n) => w.fill('bank_standard', { counterparty_key: `k${n}`, direction: 'out', account_id: account });
  const [one, two] = [rule(1), rule(2)];
  w.fill('rule_autobook_grant', { standard_id: one, granted_by: 'studio' });
  w.fill('rule_autobook_grant', { standard_id: two, granted_by: 'studio', revoked_at: AT, revoked_by: 'eva' });
  w.fill('automation_rule', { name: 'live', trigger_event: 'invoice.issued', condition: 'null', action_tool: 'create_task', action_input: '{}', enabled: 1 });
  w.fill('vorlage_schedule', { series_id: one, every: 'month', mode: 'post', post_version_id: one, status: 'active' });
  w.fill('recurring_schedule', { contact_id: contactId, lines_json: '[]', interval: 'monthly', status: 'active', auto_issue: 1, created_by: 'studio' });
  w.fill('bill_series', { contact_id: contactId, currency: 'CHF', expense_account_id: account, cadence: 'monthly', status: 'active' });
  w.fill('plugin_manifests', { name: 'muster', status: 'installed' });
  must(run(w.deps, 'studio', 'set_qr_auto_apply', { workspaceId: w.b, autoApply: true, idempotencyKey: key('qr') }), 'QR auto-apply');
  const ruleId = w.store.db.prepare('SELECT id FROM automation_rule WHERE workspace_id = ?').get(w.b).id;
  w.fill('automation_run', { rule_id: ruleId, trigger_event: 'invoice.issued', event_ref: 'e1', status: 'running', action_tool: 'create_task', action_input: '{}', actor: 'studio' });
  w.fill('automation_run', { rule_id: ruleId, trigger_event: 'invoice.issued', event_ref: 'e2', status: 'waiting', due_at: '2026-01-02T00:00:00.000Z', action_tool: 'create_task', action_input: '{}', actor: 'studio' });
  w.fill('managed_connection', { provider: 'blink', bank_ref: 'muster', state: 'active', consent_ref: 'consent_x' });
  fixtureDb(w.store).prepare('UPDATE contact SET ledger_grounding_enabled = 1 WHERE id = ?').run(contactId);
}
const live = (w, ws) => {
  const n = (sql) => w.store.db.prepare(sql).get(ws).n;
  return {
    rule_autobook_grant: n('SELECT COUNT(*) AS n FROM rule_autobook_grant WHERE workspace_id = ? AND revoked_at IS NULL AND suspended_at IS NULL'),
    automation_rule: n('SELECT COUNT(*) AS n FROM automation_rule WHERE workspace_id = ? AND enabled = 1 AND archived = 0'),
    vorlage_schedule: n("SELECT COUNT(*) AS n FROM vorlage_schedule WHERE workspace_id = ? AND status = 'active' AND mode = 'post'"),
    recurring_schedule: n("SELECT COUNT(*) AS n FROM recurring_schedule WHERE workspace_id = ? AND status = 'active'"),
    bill_series: n("SELECT COUNT(*) AS n FROM bill_series WHERE workspace_id = ? AND status = 'active'"),
    plugin_manifests: n("SELECT COUNT(*) AS n FROM plugin_manifests WHERE workspace_id = ? AND status = 'installed'"),
    qr_match_config: n('SELECT COUNT(*) AS n FROM qr_match_config WHERE workspace_id = ? AND auto_apply = 1'),
    automation_run: n("SELECT COUNT(*) AS n FROM automation_run WHERE workspace_id = ? AND status IN ('running', 'waiting')"),
    managed_connection: n("SELECT COUNT(*) AS n FROM managed_connection WHERE workspace_id = ? AND consent_ref IS NOT NULL"),
    contact: n('SELECT COUNT(*) AS n FROM contact WHERE workspace_id = ? AND ledger_grounding_enabled = 1'),
  };
};

test('S6-4: every standing permission lands switched off, what was off keeps its row, and the answer counts them', within((w) => {
  w.set(KEY, 'on');
  standing(w);
  w.takeBackup();
  const before = live(w, w.b);
  for (const [t, n] of Object.entries(before)) assert.ok(n >= 1, `control: ${t} is live in the source`);
  const r = must(w.agentRestore(), 'agent restore');
  assert.deepEqual(live(w, r.workspaceId), Object.fromEntries(Object.keys(before).map((t) => [t, 0])));
  assert.deepEqual(r.switchedOff, { ...before, [AUTOMATION_SCHEDULER_SETTING]: 1 }, 'the answer names how many of each');
  const revokedBy = w.store.db.prepare('SELECT revoked_by FROM rule_autobook_grant WHERE workspace_id = ? ORDER BY revoked_by').all(r.workspaceId).map((x) => x.revoked_by);
  assert.deepEqual(revokedBy, ['agent', 'eva']);
  const runs = w.store.db.prepare('SELECT status, error_code FROM automation_run WHERE workspace_id = ? ORDER BY event_ref').all(r.workspaceId);
  assert.deepEqual(runs.map((x) => [x.status, x.error_code]), [['failed', 'restored_copy'], ['cancelled', 'restored_copy']], 'one that waited for its day never acted, so it did not fail');
  assert.deepEqual(live(w, w.b), before, 'the source is untouched');
}));

test('S6-4b: a bill series is paused from the day of the book, not of UTC, as pausing it by hand does', within((w) => {
  w.set(KEY, 'on');
  const account = w.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? LIMIT 1').get(w.b).id;
  const made = must(run(w.deps, 'studio', 'create_contact', { workspaceId: w.b, name: 'Muster AG', partyRole: 'both', idempotencyKey: key('c') }), 'contact');
  w.fill('bill_series', { contact_id: made.contactId ?? made.contact?.id, currency: 'CHF', expense_account_id: account, cadence: 'monthly', status: 'active' });
  const pausedFrom = (now, zone) => {
    w.set('time.zone', zone);
    w.takeBackup();
    // The zone is the source's of today, as every setting of an agent's restore, whatever the backup says.
    w.set('time.zone', zone === 'UTC' ? 'Europe/Zurich' : 'UTC');
    const deps = { ...w.deps, clock: fixedClock(now) };
    const r = must(run(deps, 'agent', 'restore_backup', { source: w.backup, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, reason: 'Stand prüfen' }), 'agent restore');
    const row = w.store.db.prepare('SELECT id, status, paused_from FROM bill_series WHERE workspace_id = ?').get(r.workspaceId);
    assert.equal(row.status, 'paused');
    // Pausing the source's by hand at the same moment, in the zone in force, writes the same day.
    const own = w.store.db.prepare('SELECT id FROM bill_series WHERE workspace_id = ?').get(w.b).id;
    must(run(deps, 'studio', 'pause_bill_series', { workspaceId: w.b, billSeriesId: own, pause: true, idempotencyKey: key('p') }), 'pause');
    assert.equal(w.store.db.prepare('SELECT paused_from FROM bill_series WHERE id = ?').get(own).paused_from, row.paused_from, `${now} by hand`);
    must(run(deps, 'studio', 'pause_bill_series', { workspaceId: w.b, billSeriesId: own, pause: false, idempotencyKey: key('r') }), 'resume');
    return row.paused_from;
  };
  assert.equal(pausedFrom('2026-12-22T23:30:00.000Z', 'UTC'), '2026-12-23', 'winter, half past midnight in Zurich');
  assert.equal(pausedFrom('2026-07-21T22:30:00.000Z', 'UTC'), '2026-07-22', 'summer, half past midnight in Zurich');
  assert.equal(pausedFrom('2026-12-22T23:30:00.000Z', 'Europe/Zurich'), '2026-12-22', 'a book that keeps UTC');
}));

test('S6-5: each replaced access setting leaves one history row and one chain row, and the chain verifies', within((w) => {
  movedSinceTheBackup(w);
  const r = must(w.agentRestore(), 'agent restore');
  const rows = w.store.db
    .prepare("SELECT key, kind, old_value_json, new_value_json, actor, seat FROM workspace_setting_change WHERE workspace_id = ? AND reason LIKE 'agent_restore:%' ORDER BY key")
    .all(r.workspaceId);
  assert.deepEqual(rows.map((x) => [x.key, x.kind]), [
    ['access.agent_setup', 'set'],
    ['access.api_tokens', 'set'],
    ['agent.decide_proposals', 'reset'],
    ['agent.settings_sections', 'reset'],
    [AUTOMATION_SCHEDULER_SETTING, 'set'],
    ['creditor_payments.release_by_other', 'reset'],
    ['spesen.self_approval', 'set'],
    ['time.four_eyes', 'set'],
  ]);
  assert.deepEqual([rows[6].old_value_json, rows[6].new_value_json, rows[6].actor, rows[6].seat], ['"allow_with_reason"', '"refuse"', 'agent', 'system']);
  const chain = w.store.db.prepare("SELECT entity_id FROM audit_log WHERE workspace_id = ? AND entity_kind = 'workspace_setting' AND actor = 'agent'").all(r.workspaceId);
  assert.equal(chain.length, rows.length);
  assert.equal(must(run(w.deps, 'studio', 'get_audit_log', { workspaceId: r.workspaceId }), 'audit').chainVerified, true);
}));

test('S6-6: what an owner bounded for the agent binds it in the copy', within((w) => {
  w.set(KEY, 'on');
  w.takeBackup();
  const role = w.role('Sicherung', ['read_master_data', 'manage_data_export']);
  w.seat('agent', role); // an owner's narrowing: recorded in member_owner_bound
  const bounds = (ws) =>
    w.store.db.prepare('SELECT u.actor_id AS actor, b.dimension, b.bound, b.set_by FROM member_owner_bound b JOIN user u ON u.id = b.user_id WHERE b.workspace_id = ? ORDER BY 1, 2').all(ws);
  assert.ok(bounds(w.b).some((x) => x.actor === 'agent' && x.dimension === 'role_cap'), 'control: the source holds the bound');
  const r = must(w.agentRestore(), 'agent restore');
  assert.deepEqual(bounds(r.workspaceId), bounds(w.b));
}));

test('S6-7 (L3-2): a book whose root is in another ledger: that ledger\'s access state, never this one\'s', within((w) => {
  w.set(KEY, 'on');
  w.set(POWERS, 'as_backup');
  w.set('agent.settings_sections', 'darstellung');
  const role = w.role('Export', ['read_master_data', 'manage_data_export', 'manage_master_data']);
  w.seat('agent', role);
  w.takeBackup();
  const rootPath = join(w.dir, 'root.db');
  copyLedger(w, rootPath);
  const root = new SqliteStore({ location: rootPath, clock: fixedClock(AT) });
  const rootDeps = { ...w.deps, store: root };
  must(run(rootDeps, 'studio', 'settings_reset', { workspaceId: w.b, key: 'agent.settings_sections', idempotencyKey: key('r') }), 'withdrawn in the root');
  must(run(rootDeps, 'studio', 'define_role', { workspaceId: w.b, roleId: role, capabilities: ['read_master_data', 'manage_data_export'], idempotencyKey: key('r') }), 'narrowed in the root');
  const wanted = w.access(w.b, root.db);
  root.close();
  assert.notDeepEqual(wanted, w.access(w.b), 'control: the two ledgers differ');
  const restore = (actor, dbPath) =>
    restoreBackup(
      {
        store: w.store,
        clock: w.deps.clock,
        ids: w.deps.ids,
        actor,
        backupDir: w.deps.backupDir,
        governedSeat: true,
        copyAuthority: RESTORE_OR_IMPORT,
        restoreClause5: { fileHolder: false, embedder: false, locateRoot: () => ({ dbPath, workspaceId: w.b }) },
      },
      { source: w.backup, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, reason: 'Stand prüfen' },
    );
  const r = must(restore('agent', rootPath), 'agent restore over the other ledger');
  assert.deepEqual(w.access(r.workspaceId), wanted);
  assert.deepEqual(w.rights(r.workspaceId, 'agent'), ['read_master_data', 'manage_data_export'].sort((a, x) => CAPABILITY_IDS.indexOf(a) - CAPABILITY_IDS.indexOf(x)));
  // The agent paused in the ROOT only: refused, although its seat in this ledger is active.
  const again = new SqliteStore({ location: rootPath, clock: fixedClock(AT) });
  must(run({ ...w.deps, store: again }, 'studio', 'set_member_suspended', { workspaceId: w.b, memberId: w.memberOf(w.b, 'agent'), suspended: true, reason: 'Pause' }), 'paused in the root');
  again.close();
  const books = w.store.db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n;
  assert.equal(restore('agent', rootPath).error, 'permission_denied');
  const missing = restore('agent', join(w.dir, 'missing.db'));
  assert.deepEqual([missing.error, missing.reason], ['permission_denied', 'member_list_unreadable']);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n, books, 'nothing minted');
}));

test('S6-8 (L3-4): the seating judge refuses a person, a governed owner and a book that already has seats', within((w) => {
  const fresh = mintWorkspace(w.deps, 'Leer GmbH', 'ws-leer').workspaceId;
  const judge = (ws, actor, owner) =>
    judgeAccessChange(makeContext(w.store, { workspaceId: ws, actor, clock: w.deps.clock, ids: w.deps.ids }), {
      kind: 'system.seat_agent_restore',
      owner,
      ownerExpiresOn: null,
      agentRole: 'owner',
      agentExpiresOn: null,
      memberBounds: [],
    });
  assert.notEqual(judge(fresh, 'agent', 'studio').ok, false, 'control: the agent for a person, on a fresh book');
  assert.equal(judge(fresh, 'studio', 'k.b').error, 'person_only', 'a person, whoever the owner is (C9)');
  assert.equal(judge(fresh, 'agent', 'agent').ok, false, 'an agent as owner');
  assert.equal(judge(w.b, 'agent', 'studio').ok, false, 'a provisioned book');
}));

test('S6-9 (D278): a person\'s restore carries the bundle as it was', within((w) => {
  standing(w);
  movedSinceTheBackup(w);
  const r = must(w.personRestore(), 'person restore');
  assert.deepEqual(w.access(r.workspaceId), w.bundleAccess, 'the settings of the moment of the backup');
  assert.deepEqual(live(w, r.workspaceId), live(w, w.b), 'standing permissions as they were');
  assert.equal(r.switchedOff, undefined);
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ? AND reason LIKE 'agent_restore:%'").get(r.workspaceId).n, 0);
}));

test('S6-10: no list of keys: only what the registry marks as a fact of the books stays the bundle\'s', () => {
  // THE PIN. A key added here keeps an older value in a book an agent restored: argue why it is no rule.
  assert.deepEqual(SETTINGS.filter((d) => !isAccessStateSetting(d.key)).map((d) => d.key).sort(), [
    'documents.number_start.credit_note',
    'documents.number_start.invoice',
    'documents.number_start.order',
    'documents.number_start.quote',
    // The stock account (J06 §12): freight and valuations stand on it, and a copy that names another cannot be valued.
    'inventory.control_account',
    'invoices.bank_account_by_currency',
    'ledger.belegnummer_start',
  ]);
  assert.equal(isAccessStateSetting('unknown.key'), true, 'a key this build does not know is the source\'s');
});

test('S6-11: the approval rules in force in the source are the copy\'s; a newer source ledger refuses, nothing minted', within((w) => {
  w.set(KEY, 'on');
  const rule = (id, version) =>
    fixtureDb(w.store).prepare("INSERT INTO approval_rule (workspace_id, id, version, kind, position, created_by, created_at) VALUES (?, ?, ?, 'purchase_order', 1, 'studio', ?)").run(w.b, id, version, AT);
  rule('regel-1', 1);
  w.takeBackup();
  rule('regel-1', 2);
  const r = must(w.agentRestore(), 'agent restore');
  assert.deepEqual(w.store.db.prepare('SELECT version FROM approval_rule WHERE workspace_id = ? ORDER BY version').all(r.workspaceId).map((x) => x.version), [1, 2]);
  const rootPath = join(w.dir, 'newer.db');
  copyLedger(w, rootPath);
  const root = new SqliteStore({ location: rootPath, clock: fixedClock(AT) });
  root.db.exec('ALTER TABLE role_def ADD COLUMN zz_new TEXT');
  root.close();
  must(run(w.deps, 'studio', 'define_role', { workspaceId: w.b, name: 'Egal', capabilities: ['read_books'], idempotencyKey: key('x') }), 'a role row');
  const books = w.store.db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n;
  const seeded = new SqliteStore({ location: rootPath, clock: fixedClock(AT) });
  must(run({ ...w.deps, store: seeded }, 'studio', 'define_role', { workspaceId: w.b, name: 'Egal', capabilities: ['read_books'], idempotencyKey: key('x') }), 'a role row in the root');
  seeded.close();
  const refused = restoreBackup(
    {
      store: w.store,
      clock: w.deps.clock,
      ids: w.deps.ids,
      actor: 'agent',
      backupDir: w.deps.backupDir,
      governedSeat: true,
      copyAuthority: RESTORE_OR_IMPORT,
      restoreClause5: { fileHolder: false, embedder: false, locateRoot: () => ({ dbPath: rootPath, workspaceId: w.b }) },
    },
    { source: w.backup, newWorkspaceName: 'Kopie neu', confirmed: true, reason: 'Stand prüfen' },
  );
  assert.deepEqual([refused.error, refused.reason, refused.column], ['restore_invariant_failed', 'access_state_unknown', 'zz_new']);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM workspace').get().n, books, 'nothing minted');
}));

test('S6-12 (S16): the owner seated is one who stays, and one with a last day only when the book has no other', within((w) => {
  const db = fixtureDb(w.store);
  const day = (ws, who) => db.prepare('SELECT m.expires_on AS v FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = ?').get(ws, who)?.v;
  const last = (who, on) => db.prepare('UPDATE workspace_member SET expires_on = ? WHERE workspace_id = ? AND user_id = (SELECT id FROM user WHERE actor_id = ?)').run(on, w.b, who);
  w.set(KEY, 'on');
  w.takeBackup();
  const inv = must(run(w.deps, 'studio', 'invite_member', { workspaceId: w.b, email: 'eva@muster.example', role: 'owner', idempotencyKey: key('i') }), 'invite');
  must(run(w.deps, 'eva', 'accept_invite', { token: inv.token, idempotencyKey: key('a') }), 'eva accepts');
  last('studio', '2099-12-31');
  const kept = must(w.agentRestore(), 'one stays').workspaceId;
  assert.deepEqual([day(kept, 'studio'), day(kept, 'eva')], [undefined, null], 'the later-seated owner who stays');
  last('eva', '2098-06-30');
  const dated = must(w.agentRestore(), 'none stays').workspaceId;
  assert.deepEqual([day(dated, 'studio'), day(dated, 'eva')], ['2099-12-31', undefined], 'the earliest-seated, never longer than in the source');
}));

const RULES_BY_NAME = /_(config|setting|layout|policy|rule|pref|preference|selection|template|def|grant|right|bound)$/;
/** One row per book that is state or a secret, no rule: a counter, a progress, a key, the outward stream (off in every copy, D143). */
const ONE_ROW_NO_RULE = ['audit_head', 'backup_schedule_failure', 'config_ledger_key', 'gl_archive_purge_gate', 'journal_numbering_pending', 'model_decision_key', 'move_record', 'onboarding_progress', 'sync_publish_state'];
test('S6-13 (S17, S20): a settings table of the schema follows the source, or is named with its reason', within((w) => {
  const db = fixtureDb(w.store);
  const settings = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((t) => t.name)
    // S20: a table is one of rules by any of the names they go by, and any table that holds ONE row per book is looked at too.
    .filter((t) => {
      const cols = db.prepare(`PRAGMA table_info("${t}")`).all();
      if (!cols.some((c) => c.name === 'workspace_id')) return false;
      const key = cols.filter((c) => c.pk > 0).map((c) => c.name);
      return RULES_BY_NAME.test(t) || (key.length === 1 && key[0] === 'workspace_id' && !ONE_ROW_NO_RULE.includes(t));
    });
  assert.ok(settings.length >= 20, `the schema was read (${settings.length})`);
  const placed = new Set([...ACCESS_STATE_TABLES, ...Object.keys(STAYS_THE_BUNDLES), 'workspace_setting', 'member_owner_bound']); // the bounds of a person come with the seat (`AccessState.memberBounds`)
  assert.deepEqual(settings.filter((t) => !placed.has(t)), [], 'decide it: the source\'s (ACCESS_STATE_TABLES) or the bundle\'s with a reason (STAYS_THE_BUNDLES)');
  assert.deepEqual(Object.keys(STAYS_THE_BUNDLES).filter((t) => !settings.includes(t) || ACCESS_STATE_TABLES.includes(t)), [], 'no stale entry, none in both');
}));

test('S6-14: the answer names each setting the source replaced, and no other', within((w) => {
  w.set(KEY, 'on');
  w.takeBackup();
  const same = must(w.agentRestore(), 'nothing moved');
  w.set('time.four_eyes', 'on');
  const moved = must(w.agentRestore(), 'one moved');
  assert.deepEqual(moved.settingsFromSource.filter((k) => !same.settingsFromSource.includes(k)), ['time.four_eyes']);
  assert.equal(moved.settingsFromSource.includes(AUTOMATION_SCHEDULER_SETTING), false, 'switchedOff says that one');
  assert.equal(must(w.personRestore(), 'person').settingsFromSource, undefined);
  // S20: a rule in a table of its own has no key, so the table is named.
  assert.deepEqual(same.tablesFromSource, []);
  must(run(w.deps, 'studio', 'set_write_off_threshold', { workspaceId: w.b, thresholdMinor: 5, idempotencyKey: key('wo') }), 'ceiling');
  assert.deepEqual(must(w.agentRestore(), 'a table moved').tablesFromSource, ['payment_config']);
}));
