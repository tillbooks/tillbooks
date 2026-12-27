/**
 * A19 US-A19.9 (rows bk-pr-notice, bk-pr-history, bk-pr-rights): the owners hear when the company's own bank data changes.
 * Through the same `action.run` the transports call. What must BITE: every owner but the hand that did it, nobody else,
 * nobody of another company; a first IBAN and an unchanged one say nothing; a refused change leaves no line; a book from
 * before generation 52 stays silent. Invented names and addresses; the IBANs are over the unused clearing number 09999.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { syntheticIban } from './ebics-support.mjs';

let n = 0;
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
const key = () => `k-${(n += 1)}`;

/** Who somebody is once their invitation is taken up: asked again, because the first answer names no member yet. */
function served(deps, name) {
  const id = resolveServedActor(deps.store, `${name}@muster.example`);
  return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
}

/** A book with the founder and `people` (name: role). `deps` puts a second company into the same file. */
function book(people = {}, deps = { ...freshDeps(), actor: 'studio' }) {
  const { workspaceId } = mintWorkspace(deps, 'Muster GmbH', key());
  const run = (name, input = {}, who = deps) => getAction(name).run(who, { workspaceId, ...input });
  const as = {};
  const member = {};
  for (const [name, role] of Object.entries(people)) {
    const inv = ok(run('invite_member', { email: `${name}@muster.example`, role, idempotencyKey: key() }));
    ok(getAction('accept_invite').run(served(deps, name), { token: inv.token }));
    as[name] = served(deps, name);
    member[name] = inv.memberId;
  }
  const ledger = (number) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  const add = (i, who = deps) => ok(run('create_bank_account', { name: `Konto ${i}`, iban: syntheticIban(i), ledgerAccountId: ledger('1020'), idempotencyKey: key() }, who)).bankAccountId;
  const inbox = (who = deps) => ok(run('notifications_list', { userId: who.actor }, who)).items.map((i) => [i.summaryI18nKey.replace('notifications.summary.', ''), i.summaryParams]);
  const lines = () => deps.store.db.prepare('SELECT COUNT(*) AS n FROM inbox_item WHERE workspace_id = ?').get(workspaceId).n;
  return { deps, workspaceId, run, as, member, add, ledger, inbox, lines };
}

test('a changed IBAN reaches every owner but the one who changed it by hand, and nobody else', () => {
  const b = book({ anna: 'owner', beat: 'bookkeeper', carla: 'owner' });
  const id = b.add(21);
  assert.equal(b.lines(), 0, 'the first account replaces nothing');
  ok(b.run('update_bank_account', { bankAccountId: id, iban: syntheticIban(22) }, b.as.anna));
  assert.deepEqual(b.inbox(), [['own_iban_changed', { account: 'Konto 21' }]]);
  assert.deepEqual(b.inbox(b.as.carla), [['own_iban_changed', { account: 'Konto 21' }]]);
  assert.equal(b.lines(), 2, 'neither the hand itself nor the bookkeeper');
  ok(b.run('update_bank_account', { bankAccountId: id, iban: syntheticIban(23) }, b.as.beat));
  assert.equal(b.lines(), 5, 'a bookkeeper: all three owners');
  const history = JSON.stringify(ok(b.run('config_history', { object: `bankAccounts.${id}.iban` })));
  for (const i of [21, 22, 23]) assert.ok(history.includes(syntheticIban(i)), 'old and new number are in the history');
  assert.ok(!JSON.stringify(b.deps.store.db.prepare('SELECT * FROM inbox_item').all()).includes('09999'), 'no number in the line');
});

test('an unchanged IBAN, another field, a refused change and a repeated call say nothing more', () => {
  const b = book({ anna: 'owner' });
  const id = b.add(24);
  const edit = (more) => b.run('update_bank_account', { bankAccountId: id, ...more }, b.as.anna);
  ok(edit({ iban: syntheticIban(24), name: 'Hauptkonto' }));
  assert.equal(edit({ iban: 'CH00 0000' }).ok, false);
  assert.equal(b.lines(), 0);
  const once = { iban: syntheticIban(25), idempotencyKey: key() };
  ok(edit(once));
  ok(edit(once));
  assert.deepEqual(b.inbox(), [['own_iban_changed', { account: 'Hauptkonto' }]]);
  assert.equal(b.run('create_bank_account', { name: 'Doppelt', iban: syntheticIban(25), ledgerAccountId: 'x', idempotencyKey: key() }, b.as.anna).ok, false);
  assert.equal(b.lines(), 1);
});

test('a further account and a replaced company IBAN are told; the first company IBAN is not', () => {
  const b = book({ anna: 'owner' });
  b.add(26, b.as.anna);
  b.add(27, b.as.anna);
  const company = (i) => ok(b.run('set_creditor_profile', { creditorName: 'Muster GmbH', iban: syntheticIban(i), address: { street: 'Beispielweg', houseNo: '1', zip: '9999', city: 'Musterdorf', country: 'CH' } }, b.as.anna));
  company(26);
  assert.deepEqual(b.inbox(), [['own_iban_added', { account: 'Konto 27' }]]);
  company(26);
  company(27);
  assert.deepEqual(b.inbox().map(([k]) => k).sort(), ['own_iban_added', 'own_iban_company']);
});

test('what the agent proposed and a person approved is nobody\'s hand: the approver hears too', () => {
  const b = book({ anna: 'owner' });
  const id = b.add(28);
  const args = { workspaceId: b.workspaceId, bankAccountId: id, iban: syntheticIban(29), idempotencyKey: key() };
  const drafted = JSON.parse(callTool({ ...b.deps, actor: 'agent' }, 'update_bank_account', args).content[0].text);
  assert.equal(b.lines(), 0, 'a proposal changes nothing yet');
  ok(b.run('approve_drafted_action', { actionId: drafted.actionId }));
  assert.equal(ok(b.run('get_bank_account', { bankAccountId: id })).bankAccount.iban, syntheticIban(29));
  assert.equal(b.inbox().length, 1);
  assert.equal(b.inbox(b.as.anna).length, 1);
});

test('a number that stands only on an account put away is told when it comes back into use', () => {
  const b = book({ anna: 'owner' });
  const company = (i) => ok(b.run('set_creditor_profile', { creditorName: 'Muster GmbH', iban: syntheticIban(i), address: { street: 'Beispielweg', houseNo: '1', zip: '9999', city: 'Musterdorf', country: 'CH' } }, b.as.anna));
  const first = b.add(61);
  ok(b.run('archive_bank_account', { bankAccountId: first }));
  company(61);
  assert.deepEqual(b.inbox().map(([k]) => k), ['own_iban_company'], 'put away is not in use');
  const other = book({ anna: 'owner' });
  other.add(62);
  ok(other.run('set_creditor_profile', { creditorName: 'Muster GmbH', iban: syntheticIban(62), address: { street: 'Beispielweg', houseNo: '1', zip: '9999', city: 'Musterdorf', country: 'CH' } }, other.as.anna));
  assert.deepEqual(other.inbox(), [], 'the number of an account in use sends nobody to a new place');
});

test('a paused owner and the owner of another company hear nothing', () => {
  const deps = { ...freshDeps(), actor: 'studio' };
  const other = book({ dora: 'owner' }, deps);
  const b = book({ anna: 'owner', emil: 'bookkeeper' }, deps);
  const id = b.add(30);
  ok(b.run('set_member_suspended', { memberId: b.member.anna, suspended: true }));
  ok(b.run('update_bank_account', { bankAccountId: id, iban: syntheticIban(31) }, b.as.emil));
  assert.equal(b.inbox().length, 1);
  assert.equal(b.lines(), 1);
  assert.equal(other.lines(), 0);
  assert.equal(other.inbox(other.as.dora).length, 0);
});

test('a one-person book: your own hand says nothing, and with the setting off nobody hears', () => {
  const alone = book();
  const id = alone.add(32);
  ok(alone.run('update_bank_account', { bankAccountId: id, iban: syntheticIban(33) }));
  assert.equal(alone.lines(), 0);
  const b = book({ anna: 'owner' });
  const other = b.add(34);
  ok(b.run('settings_set', { key: 'bank.own_iban_notice', value: 'off', idempotencyKey: key() }));
  ok(b.run('update_bank_account', { bankAccountId: other, iban: syntheticIban(35) }, b.as.anna));
  assert.equal(b.lines(), 0);
  assert.equal(b.run('settings_set', { key: 'bank.own_iban_notice', value: 'owners', idempotencyKey: key() }, { ...b.deps, actor: 'agent' }).ok, false, 'the agent never switches it');
});

test('nobody mutes an owner for this line, not even the owner alone', () => {
  const b = book({ anna: 'owner', beat: 'bookkeeper' });
  const id = b.add(36);
  ok(b.run('notifications_set_preference', { userId: 'studio', event: 'bank_account.iban_changed', channel: 'inbox', enabled: false, digest: 'instant', idempotencyKey: key() }));
  ok(b.run('update_bank_account', { bankAccountId: id, iban: syntheticIban(37) }, b.as.beat));
  assert.deepEqual([b.inbox().length, b.inbox(b.as.anna).length], [1, 1]);
});

const profile = (b, iban, who = b.deps) =>
  ok(b.run('set_creditor_profile', { creditorName: 'Muster GmbH', iban, address: { street: 'Beispielweg', houseNo: '1', zip: '9999', city: 'Musterdorf', country: 'CH' } }, who));

test('the first Bankkonto beside another company IBAN is told, beside the same one it is not', () => {
  const b = book({ beat: 'bookkeeper' });
  profile(b, syntheticIban(40));
  b.add(41, b.as.beat);
  assert.deepEqual(b.inbox(), [['own_iban_added', { account: 'Konto 41' }]]);
  const same = book({ beat: 'bookkeeper' });
  profile(same, syntheticIban(42).replace(/(.{4})(?=.)/g, '$1 '));
  same.add(42, same.as.beat);
  assert.equal(same.lines(), 0);
});

test('a first company IBAN no Bankkonto has is told; other spacing is no change', () => {
  const b = book({ anna: 'owner' });
  b.add(43);
  profile(b, syntheticIban(44), b.as.anna);
  assert.deepEqual(b.inbox().map(([k]) => k), ['own_iban_company']);
  profile(b, syntheticIban(44).replace(/(.{4})(?=.)/g, '$1 '), b.as.anna);
  assert.equal(b.lines(), 1);
});

test('an account that comes back from the archive is told, once, by either way back', () => {
  const b = book({ beat: 'bookkeeper' });
  b.add(45);
  const id = b.add(46);
  ok(b.run('archive_bank_account', { bankAccountId: id }));
  ok(b.run('unarchive_bank_account', { bankAccountId: id }, b.as.beat));
  ok(b.run('unarchive_bank_account', { bankAccountId: id }, b.as.beat));
  assert.deepEqual(b.inbox(), [['own_iban_returned', { account: 'Konto 46' }]]);
  ok(b.run('archive_bank_account', { bankAccountId: id }));
  const again = ok(b.run('create_bank_account', { name: 'Neuer Name', iban: syntheticIban(46), ledgerAccountId: b.ledger('1020'), idempotencyKey: key() }, b.as.beat));
  assert.equal(again.broughtBack, true, JSON.stringify(again));
  assert.equal(b.inbox().filter(([k]) => k === 'own_iban_returned').length, 2);
});

test('an owner whose membership has run out hears nothing; before the first invitation the founder hears of the agent', () => {
  const b = book({ anna: 'owner', beat: 'bookkeeper' });
  const id = b.add(47);
  ok(b.run('set_member_expiry', { memberId: b.member.anna, expiresOn: '2000-01-01' }));
  ok(b.run('update_bank_account', { bankAccountId: id, iban: syntheticIban(48) }, b.as.beat));
  assert.deepEqual([b.inbox().length, b.lines()], [1, 1]);
  const alone = book();
  const own = alone.add(49);
  const args = { workspaceId: alone.workspaceId, bankAccountId: own, iban: syntheticIban(50), idempotencyKey: key() };
  const drafted = JSON.parse(callTool({ ...alone.deps, actor: 'agent' }, 'update_bank_account', args).content[0].text);
  ok(alone.run('approve_drafted_action', { actionId: drafted.actionId }));
  assert.equal(alone.inbox().length, 1);
});

test('bk-pr-rights: a role can be kept away from the bank accounts of the company and keep the rest of the master data', () => {
  const b = book();
  const roleId = ok(b.run('define_role', { name: 'Büro', capabilities: ['read_master_data', 'manage_master_data'], idempotencyKey: key() })).roleId;
  const inv = ok(b.run('invite_member', { email: 'finn@muster.example', role: roleId, idempotencyKey: key() }));
  ok(getAction('accept_invite').run(served(b.deps, 'finn'), { token: inv.token }));
  const finn = served(b.deps, 'finn');
  const id = b.add(38);
  ok(b.run('update_bank_account', { bankAccountId: id, name: 'Vorher' }, finn));
  ok(b.run('settings_set', { key: 'access.action_rights', value: 'on', idempotencyKey: key() }));
  ok(b.run('set_role_action_rights', { roleId, blocked: ['create_bank_account', 'update_bank_account', 'archive_bank_account', 'unarchive_bank_account'] }));
  const refused = b.run('update_bank_account', { bankAccountId: id, iban: syntheticIban(39) }, finn);
  assert.deepEqual([refused.ok, refused.error, refused.actionBlocked], [false, 'permission_denied', true]);
  ok(b.run('create_contact', { name: 'Beispiel AG', partyRole: 'customer', kind: 'company', idempotencyKey: key() }, finn));
});

test('generation 52: a book from before stays silent, a stored choice is kept, a new company hears', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-own-iban-g50-'));
  try {
    const file = join(dir, 'till.db');
    new SqliteStore({ location: file }).close();
    const raw = new Database(file);
    registerAccessGate(raw);
    const ws = raw.prepare("INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, 'CHF', '01-01', '2026-01-01T00:00:00.000Z')");
    ws.run('ws_follow', 'Muster GmbH');
    ws.run('ws_chosen', 'Beispiel AG');
    raw.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES ('ws_chosen', 'bank.own_iban_notice', '\"owners\"', '2026-01-01T00:00:00.000Z', 'studio')").run();
    raw.pragma('user_version = 49');
    raw.close();
    const store = new SqliteStore({ location: file });
    const value = (id) => store.db.prepare("SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = 'bank.own_iban_notice'").get(id)?.value_json;
    ws50(store.db);
    assert.deepEqual([value('ws_follow'), value('ws_chosen'), value('ws_new')], ['"off"', '"owners"', undefined]);
    DATA_MIGRATIONS.find((m) => m.generation === 52).apply(store.db);
    assert.deepEqual([value('ws_follow'), value('ws_chosen')], ['"off"', '"owners"'], 'run again it moves nothing it pinned');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
const ws50 = (db) => db.prepare("INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES ('ws_new', 'Neu GmbH', 'CHF', '01-01', '2026-01-01T00:00:00.000Z')").run();
