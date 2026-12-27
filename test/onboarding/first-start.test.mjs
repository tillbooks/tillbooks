/**
 * The engine half of the guided first start (pick B, 23.12.2026): the local agent the process heard and what it set up,
 * whether this caller may make a company at all, and the four settings. The steps themselves are Studio tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { agentPresence, noteAgent, noteAgentMade } from '../../dist/api/agent-presence.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { heldByBankAccount } from '../../dist/core/onboarding/index.js';
import { SETUP_SOURCES, setupSourcesProblem } from '../../dist/core/onboarding/firstRunSettings.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);
const status = (deps) => call(deps, 'delivery_status', {});
const served = (deps, subject) => {
  const id = resolveServedActor(deps.store, subject);
  return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
};
const AT = '2026-12-23T10:00:00.000Z';
/** Before anything these tests make. */
const EARLY = '2000-01-01T00:00:00.000Z';

test('delivery_status says whether create_workspace lets the caller in, and says the same as the verb', () => {
  const deps = freshDeps();
  assert.equal(status(deps).mayCreateCompany, true);
  const { workspaceId } = mintWorkspace(deps);
  const mail = 'treuhand@beispiel.example';
  const invited = call({ ...deps, actor: 'studio' }, 'invite_member', { workspaceId, email: mail, role: 'bookkeeper', idempotencyKey: 'fs-inv' });
  assert.equal(invited.ok, true, JSON.stringify(invited));
  for (const may of [false, true]) {
    if (may) assert.equal(call(served(deps, mail), 'accept_invite', { token: invited.token }).ok, true);
    const who = served(deps, mail);
    assert.equal(status(who).mayCreateCompany, may);
    assert.equal(call(who, 'create_workspace', { name: `Mandat ${may}`, idempotencyKey: `fs-${may}` }).ok, may);
  }
});

test('the agent a process heard is told to the own machine only, and carries no name out of a book', () => {
  const deps = freshDeps();
  assert.equal(status(deps).agent, null);
  noteAgent(deps.store, 'Claude <script>', AT);
  const made = call(deps, 'create_workspace', { name: 'Geheime Firma', idempotencyKey: 'fs-made' });
  const at = deps.clock.now();
  noteAgentMade(deps.store, 'create_workspace', { name: 'Geheime Firma' }, made, EARLY);
  const { agent } = status(deps);
  assert.deepEqual({ ...agent, made: agent.made.map((m) => ({ ...m, at: null })) }, { client: 'Claude script', lastSeenAt: AT, made: [{ verb: 'create_workspace', workspaceId: made.workspaceId, ref: made.workspaceId, at: null }] });
  assert.ok(agent.made[0].at <= at);
  assert.equal(JSON.stringify(agent).includes('Geheime'), false);
  assert.equal(status(served(deps, 'nobody@beispiel.example')).agent, null, 'one caller is never named to another');
});

test('the last agent in the books is told when it runs in a process of its own: newest first, own companies only, never on a server', () => {
  const deps = freshDeps();
  const owner = { ...deps, actor: 'studio' };
  assert.equal(status(owner).lastAgent, null);
  const { workspaceId } = call(owner, 'create_workspace', { name: 'Musterwerk GmbH', idempotencyKey: 'la-1' });
  const ago = (days) => new Date(Date.parse(deps.clock.now()) - days * 86_400_000).toISOString();
  const add = (id, label, at, key = null) => deps.store.db.prepare("INSERT INTO agent_session (id, workspace_id, actor, client_label, transport_key, started_at, last_at) VALUES (?, ?, 'agent', ?, ?, ?, ?)").run(id, workspaceId, label, key, at, at);
  add('s0', 'claude-code', ago(31));
  assert.equal(status(owner).lastAgent, null, 'a month without work: it may be gone');
  add('s1', 'claude-ai', ago(5));
  add('s2', 'cursor-vscode', ago(3));
  add('s3', null, ago(2));
  add('s4', 'TILL Composer', ago(1), 'composer:studio');
  assert.deepEqual(status(owner).lastAgent, { client: 'cursor-vscode', lastSeenAt: ago(3) });
  assert.equal(status(owner).agent, null, 'this process heard none: the first start is told so still');
  assert.equal(status(served(deps, 'nobody@beispiel.example')).lastAgent, null, 'one caller is never named to another');
  const invited = call(owner, 'invite_member', { workspaceId, email: 'andere@beispiel.example', role: 'viewer', idempotencyKey: 'la-inv' });
  assert.equal(invited.ok, true, JSON.stringify(invited));
  assert.equal(status({ ...deps, actor: 'agent_fremd' }).lastAgent, null, 'not out of a company the reader may not open');
});

test('what was made in a company the reader may not open is not told', () => {
  const deps = freshDeps();
  noteAgent(deps.store, 'Claude', AT);
  const owner = { ...deps, actor: 'studio' };
  const made = call(owner, 'create_workspace', { name: 'Fremde Firma', idempotencyKey: 'fs-foreign' });
  noteAgentMade(deps.store, 'create_workspace', {}, made, EARLY);
  assert.equal(status(owner).agent.made.length, 1);
  const invited = call(owner, 'invite_member', { workspaceId: made.workspaceId, email: 'andere@beispiel.example', role: 'viewer', idempotencyKey: 'fs-inv2' });
  assert.equal(invited.ok, true, JSON.stringify(invited));
  const list = call({ ...deps, actor: 'agent_fremd' }, 'list_workspaces', {}).workspaces.map((w) => w.workspaceId);
  assert.deepEqual(status({ ...deps, actor: 'agent_fremd' }).agent.made.map((m) => m.workspaceId), list, 'the same companies as list_workspaces');
  assert.deepEqual(list, []);
});

test('only what the agent really made is remembered, once, and never the answer to an old key', () => {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { store } = deps;
  const { workspaceId } = mintWorkspace(deps);
  noteAgentMade(store, 'create_workspace', {}, { ok: true, workspaceId }, EARLY);
  assert.equal(agentPresence(store), null, 'nobody spoke');
  noteAgent(store, undefined, AT);
  noteAgentMade(store, 'create_workspace', {}, { ok: true, workspaceId }, '9999-01-01T00:00:00.000Z');
  assert.deepEqual(agentPresence(store).made, [], 'its row is older than the call: a key sent again');
  const add = store.db.prepare("INSERT INTO bank_account (id, workspace_id, name, iban, ledger_account_id, created_at) SELECT 'ba_1', ?, 'Konto', 'CH9300762011623852957', id, ? FROM account WHERE workspace_id = ? LIMIT 1");
  assert.equal(add.run(workspaceId, AT, workspaceId).changes, 1);
  const bank = (answer) => noteAgentMade(store, 'create_bank_account', { workspaceId }, answer, EARLY);
  bank({ ok: false, error: 'permission_denied' });
  bank({ ok: true, drafted: true, bankAccountId: 'ba_1' });
  bank({ ok: true, dryRun: true, bankAccountId: 'ba_1' });
  assert.deepEqual(agentPresence(store).made, []);
  bank({ ok: true, bankAccountId: 'ba_1' });
  bank({ ok: true, bankAccountId: 'ba_1' });
  noteAgentMade(store, 'post_entry', { workspaceId }, { ok: true, entryId: 'je_1' }, EARLY);
  assert.deepEqual(agentPresence(store).made, [{ verb: 'create_bank_account', workspaceId, ref: 'ba_1', at: AT }]);
});

test('setup.sources takes known programs, each once, and refuses the rest before anything is stored', () => {
  assert.equal(setupSourcesProblem(''), null);
  assert.equal(setupSourcesProblem(SETUP_SOURCES.join(',')), null);
  assert.match(setupSourcesProblem('banana_tsv,erfunden'), /erfunden/);
  assert.match(setupSourcesProblem('banana_tsv,banana_tsv'), /twice/);
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const set = (value, k) => call(deps, 'settings_set', { workspaceId, key: 'setup.sources', value, idempotencyKey: k });
  assert.equal(set('banana_tsv,erfunden', 'fs-bad').ok, false);
  assert.equal(set('banana_tsv,topal', 'fs-ok').ok, true);
  assert.equal(call(deps, 'settings_get', { workspaceId, key: 'setup.sources' }).setting.value, 'banana_tsv,topal');
});

test('the defaults keep the start guided for a first company, with the agent row and the steps', () => {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const value = (key) => call(deps, 'settings_get', { workspaceId, key }).setting.value;
  assert.deepEqual(['setup.first_run_shape', 'setup.agent_row', 'setup.steps_after_create', 'setup.sources'].map(value), ['auto', 'shown', 'offer', '']);
});

test('a Bankkonto goes back with one click only while nothing names it, whatever the table', () => {
  const deps = freshDeps();
  const db = deps.store.db;
  const { workspaceId } = mintWorkspace(deps);
  const accounts = call(deps, 'list_accounts', { workspaceId }).accounts;
  const ledgerAccountId = accounts.find((a) => a.number === '1020').id;
  const make = (n, iban) => call(deps, 'create_bank_account', { workspaceId, name: `Konto ${n}`, iban, currency: 'CHF', ledgerAccountId, idempotencyKey: `fs-b${n}` }).bankAccountId;
  const id = make(1, 'CH9300762011623852957');
  const off = (key) => call(deps, 'archive_bank_account', { workspaceId, bankAccountId: id, onlyIfEmpty: true, idempotencyKey: key });
  const archived = () => db.prepare('SELECT archived FROM bank_account WHERE id = ?').get(id).archived;
  const held = (by, what) => {
    assert.deepEqual({ error: off(`fs-off-${what}`).error, heldBy: off(`fs-off2-${what}`).heldBy }, { error: 'bank_account_not_empty', heldBy: by }, what);
    assert.equal(archived(), 0, what);
  };

  // Every table with the column counts: a row in each one, keys of other tables set aside, keeps the account.
  const tables = db.prepare("SELECT m.name AS name FROM sqlite_master m JOIN pragma_table_info(m.name) c ON c.name = 'bank_account_id' WHERE m.type = 'table'").all().map((r) => r.name);
  assert.ok(['bank_statement', 'bank_txn', 'payment', 'payment_batch', 'ebics_connection_account'].every((t) => tables.includes(t)), tables.join());
  db.pragma('foreign_keys = OFF');
  db.pragma('ignore_check_constraints = ON');
  for (const table of tables) {
    const cols = db.prepare(`SELECT name, type, "notnull" AS must, dflt_value AS dflt, pk FROM pragma_table_info('${table}')`).all().filter((c) => c.name === 'bank_account_id' || c.name === 'workspace_id' || ((c.must || c.pk) && c.dflt === null));
    const value = (c) => (c.name === 'bank_account_id' ? id : c.name === 'workspace_id' ? workspaceId : /INT|REAL|NUM/i.test(c.type) ? 1 : 'x');
    const undo = new Error('undo');
    assert.throws(() => deps.store.tx(() => {
      db.prepare(`INSERT INTO ${table} (${cols.map((c) => `"${c.name}"`).join()}) VALUES (${cols.map(() => '?').join()})`).run(...cols.map(value));
      assert.equal(heldByBankAccount({ store: deps.store, workspaceId }, id, ledgerAccountId), table);
      throw undo;
    }), undo, table);
  }
  db.pragma('foreign_keys = ON');
  db.pragma('ignore_check_constraints = OFF');

  const mapped = call({ ...deps, actor: 'studio' }, 'settings_set', { workspaceId, key: 'invoices.bank_account_by_currency', value: `CHF=${id}`, idempotencyKey: 'fs-map' });
  assert.equal(mapped.ok, true, JSON.stringify(mapped));
  held('workspace_setting', 'a setting names it');
  db.prepare("DELETE FROM workspace_setting WHERE key = 'invoices.bank_account_by_currency'").run();

  // What names it inside a stored text: an invoice that went out, a plan, a proposal that waits (one decided is history).
  const text = JSON.stringify({ bank: { bankAccountId: id } });
  const raw = (sql, ...of) => db.prepare(sql).run(...of);
  db.pragma('foreign_keys = OFF');
  const back = new Error('back');
  assert.throws(() => deps.store.tx(() => {
    raw("INSERT INTO document_snapshot (id, workspace_id, document_id, snapshot_version, payload_json, created_at) VALUES ('sn', ?, 'd', 1, ?, 'x')", workspaceId, text);
    assert.equal(heldByBankAccount({ store: deps.store, workspaceId }, id, ledgerAccountId), 'document_snapshot');
    throw back;
  }), back);
  raw("INSERT INTO agent_action (id, workspace_id, actor, action_tool, payload_json, status, created_at) VALUES ('ac', ?, 'agent', 'import_bank_statement', ?, 'pending', 'x')", workspaceId, text);
  held('agent_action', 'a proposal waits on it');
  raw("UPDATE agent_action SET status = 'rejected' WHERE id = 'ac'");
  raw("UPDATE bank_account SET opening_balance_date = '2026-01-01' WHERE id = ?", id);
  held('opening_balance', 'an opening balance of 0 was entered');
  raw('UPDATE bank_account SET opening_balance_date = NULL WHERE id = ?', id);
  db.pragma('foreign_keys = ON');
  assert.equal(call(deps, 'archive_bank_account', { workspaceId: mintWorkspace(deps).workspaceId, bankAccountId: 'none', onlyIfEmpty: true, idempotencyKey: 'fs-none' }).error, 'bank_account_not_found');

  const other = accounts.find((a) => a.number === '3400').id;
  const before = off('fs-off-free');
  assert.equal(before.ok, true, JSON.stringify(before));
  assert.equal(archived(), 1);
  assert.equal(call(deps, 'unarchive_bank_account', { workspaceId, bankAccountId: id, idempotencyKey: 'fs-un' }).ok, true);
  const booked = call({ ...deps, actor: 'studio' }, 'post_entry', { workspaceId, date: '2026-12-01', description: 'Honorar bar auf Bank', source: 'manual', lines: [{ account: ledgerAccountId, debit: 1000 }, { account: other, credit: 1000 }], idempotencyKey: 'fs-e' });
  assert.equal(booked.ok, true, JSON.stringify(booked));
  held('journal_line', 'an entry stands on its account');
  // Without the word the verb archives as it always did, and another company's account is not found.
  assert.equal(call(deps, 'archive_bank_account', { workspaceId, bankAccountId: id, idempotencyKey: 'fs-plain' }).ok, true);
  const foreign = call({ ...deps, actor: 'studio' }, 'create_workspace', { name: 'Andere Firma', idempotencyKey: 'fs-other' }).workspaceId;
  assert.notEqual(foreign, workspaceId);
  assert.equal(call(deps, 'archive_bank_account', { workspaceId: foreign, bankAccountId: id, onlyIfEmpty: true, idempotencyKey: 'fs-foreign' }).error, 'bank_account_not_found');
});

test('a Bankkonto taken back while it was empty comes back with the values of the new call; one with something on it is refused', () => {
  const deps = freshDeps();
  const db = deps.store.db;
  const { workspaceId } = mintWorkspace(deps);
  const accounts = call(deps, 'list_accounts', { workspaceId }).accounts;
  const on = (number) => accounts.find((a) => a.number === number).id;
  const iban = 'CH9300762011623852957';
  const make = (key, over = {}, ws = workspaceId) => call(deps, 'create_bank_account', { workspaceId: ws, name: 'Geschäftskonto', iban, currency: 'CHF', ledgerAccountId: on('1020'), idempotencyKey: key, ...over });
  const off = (bankAccountId, key) => assert.equal(call(deps, 'archive_bank_account', { workspaceId, bankAccountId, onlyIfEmpty: true, idempotencyKey: key }).ok, true);
  const row = () => db.prepare('SELECT id, name, currency, ledger_account_id AS ledger, archived FROM bank_account WHERE workspace_id = ? AND iban = ?').all(workspaceId, iban);

  // A wrong proposal: another name, currency and ledger account. The next call decides all of them.
  const { bankAccountId: id } = make('rb-1', { name: 'Falscher Name', currency: 'EUR', ledgerAccountId: on('1000') });
  assert.deepEqual({ ...make('rb-live') }, { ok: false, error: 'duplicate_iban', iban }, 'a live one stays a refusal');
  off(id, 'rb-off');
  // A value that is refused brings nothing back.
  assert.equal(make('rb-bad', { ledgerAccountId: on('1100') }).error, 'needs_ledger_account');
  assert.equal(row()[0].archived, 1);
  const back = make('rb-2');
  assert.deepEqual({ ...back }, { ok: true, bankAccountId: id, isQrIban: false, broughtBack: true });
  assert.deepEqual(row(), [{ id, name: 'Geschäftskonto', currency: 'CHF', ledger: on('1020'), archived: 0 }]);
  assert.deepEqual(db.prepare("SELECT action FROM audit_log WHERE entity_kind = 'bank_account' AND entity_id = ? ORDER BY rowid").all(id).map((r) => r.action), ['create', 'archive', 'update', 'unarchive']);

  // The same key again answers the same and changes nothing, also after the account went back once more.
  off(id, 'rb-off2');
  assert.deepEqual({ ...make('rb-2') }, { ...back });
  assert.equal(row()[0].archived, 1);

  // Something on it: it stays archived, and the refusal says so.
  db.prepare("UPDATE bank_account SET opening_balance_date = '2026-01-01' WHERE id = ?").run(id);
  assert.deepEqual({ ...make('rb-3') }, { ok: false, error: 'duplicate_iban', iban, archived: true, bankAccountId: id });
  db.prepare('UPDATE bank_account SET opening_balance_date = NULL WHERE id = ?').run(id);
  const posted = call(deps, 'post_entry', { workspaceId, date: '2026-07-01', source: 'manual', description: 'Einlage', lines: [{ account: on('1020'), debit: 100 }, { account: on('2800'), credit: 100 }], idempotencyKey: 'rb-p' });
  assert.equal(posted.ok, true, JSON.stringify(posted));
  assert.equal(make('rb-4').archived, true);
  assert.equal(row()[0].archived, 1);

  // Another company's archived account is none of this one's business.
  const other = call({ ...deps, actor: 'studio' }, 'create_workspace', { name: 'Andere Firma', idempotencyKey: 'rb-other' }).workspaceId;
  assert.notEqual(other, workspaceId);
  const theirs = call(deps, 'list_accounts', { workspaceId: other }).accounts.find((a) => a.number === '1020').id;
  const own = make('rb-5', { ledgerAccountId: theirs }, other);
  assert.ok(own.ok && own.bankAccountId !== id && own.broughtBack === undefined);
  assert.equal(row()[0].archived, 1);
});
