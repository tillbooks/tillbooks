/**
 * A24 US-A24.28, US-A24.29, US-A24.88 (the owner's pick of 23.12.2026), driven through the same `action.run` the transports
 * call: a role changed in words, a role by copy, its history, several people in one act.
 *
 * What must BITE: the change moves exactly the difference in the stored role; who may change a role is who might before;
 * nobody widens their own rights; the agent narrows and never grants; a refusal leaves nothing written; every person has
 * their own audit row; nothing crosses into another workspace. Invented names only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { AREA_TABLE, CAPABILITY_IDS, rightsOfWord, templateRights } from '../../dist/core/access/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);
const ok = (r, why = '') => {
  assert.equal(r.ok, true, `${why} ${JSON.stringify(r)}`);
  return r;
};
const sorted = (xs) => [...xs].sort();

function served(deps, subject) {
  const id = resolveServedActor(deps.store, subject);
  return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
}

/** A book with the studio seat as owner and the named people accepted in their roles. */
function book(people = {}) {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const ids = {};
  const all = { rita: 'viewer', ...people };
  for (const [name, role] of Object.entries(all)) {
    const inv = ok(call(deps, 'invite_member', { workspaceId, email: `${name}@muster.example`, role, idempotencyKey: `inv-${name}` }));
    ok(call(served(deps, `${name}@muster.example`), 'accept_invite', { token: inv.token }));
    ids[name] = inv.memberId;
  }
  const run = (name, input = {}, who = deps) => call(who, name, { workspaceId, ...input });
  return { deps, workspaceId, ids, run, as: (name) => served(deps, `${name}@muster.example`), agent: { ...deps, actor: 'agent' } };
}

let n = 0;
const role = (b, name, capabilities) => ok(b.run('define_role', { name, capabilities, idempotencyKey: `r-${++n}` })).roleId;
const set = (b, key, value) => ok(b.run('settings_set', { key, value, idempotencyKey: `s-${++n}` }), key);
const roleRow = (b, id) => ok(b.run('list_roles')).roles.find((r) => r.id === id);
const stored = (b, id) => JSON.parse(b.deps.store.db.prepare('SELECT capabilities_json FROM role_def WHERE workspace_id = ? AND id = ?').get(b.workspaceId, id).capabilities_json);
const auditCount = (b) => b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?').get(b.workspaceId).n;
const auditOf = (b, id) => b.deps.store.db.prepare('SELECT action FROM audit_log WHERE workspace_id = ? AND entity_id = ? ORDER BY rowid').all(b.workspaceId, id).map((r) => r.action);
const memberRows = (b) => b.deps.store.db.prepare('SELECT id, role, suspended_at, expires_on FROM workspace_member WHERE workspace_id = ? ORDER BY id').all(b.workspaceId);

// --- a role in words ---------------------------------------------------------------------------------------------------

test('set_role_area over every pair of words of every area: the stored role holds exactly the difference, and the answer takes it back', () => {
  const b = book();
  const id = role(b, 'Probe', []);
  let pairs = 0;
  for (const e of AREA_TABLE) {
    const bystander = e.id === 'aufgaben' ? 'time.read' : 'tasks.read';
    for (const from of e.words) {
      for (const to of e.words.filter((w) => w !== from)) {
        const before = sorted([bystander, ...rightsOfWord(e.id, from)]);
        ok(b.run('define_role', { roleId: id, capabilities: before, idempotencyKey: `p-${++n}` }));
        const r = b.run('set_role_area', { roleId: id, area: e.id, word: to });
        if (to === 'kein' && e.readWith) {
          assert.equal(r.error, 'area_read_elsewhere', `${e.id}: «kein» would not be true while ${e.readWith} stays`);
          assert.equal(r.capability, e.readWith);
          assert.deepEqual(sorted(stored(b, id)), before, 'and nothing is written');
          continue;
        }
        ok(r, `${e.id} ${from} -> ${to}`);
        const want = sorted(new Set([bystander, ...rightsOfWord(e.id, to)]));
        assert.deepEqual(sorted(stored(b, id)), want, `${e.id} ${from} -> ${to}`);
        assert.deepEqual(sorted(r.given), want.filter((c) => !before.includes(c)));
        assert.deepEqual(sorted(r.taken), before.filter((c) => !want.includes(c)));
        assert.equal(r.areas.find((a) => a.area === e.id)?.to, to);
        if (r.changed) ok(b.run('set_role_area', { roleId: id, rights: { give: r.taken, take: r.given } }));
        assert.deepEqual(sorted(stored(b, id)), before, `${e.id}: and back`);
        pairs += 1;
      }
    }
  }
  assert.ok(pairs > 100, `${pairs}`);
});

test('the same word again writes nothing: no row, no audit', () => {
  const b = book();
  const id = role(b, 'Kasse Laden', ['cash.read']);
  const input = { roleId: id, area: 'kasse', word: 'bearbeiten' };
  assert.equal(ok(b.run('set_role_area', input)).changed, true);
  const before = auditCount(b);
  assert.equal(ok(b.run('set_role_area', input)).changed, false);
  assert.equal(auditCount(b), before);
});

test('a word that reaches another area says so: taking the reading of Verkauf makes Bank «teilweise»', () => {
  const b = book();
  const id = role(b, 'Zahlerin', ['read_sales', 'pay']);
  const r = ok(b.run('set_role_area', { roleId: id, area: 'verkauf', word: 'kein' }));
  assert.deepEqual(r.areas, [
    { area: 'verkauf', from: 'lesen', to: 'kein' },
    { area: 'zahlungen', from: 'freigeben', to: 'teilweise' },
  ]);
  assert.deepEqual(r.taken, ['read_sales'], 'and nothing of Bank is taken silently');
});

test('exactly one change per call, only words and ticks the area has, only rights that exist', () => {
  const b = book();
  const id = role(b, 'Probe', ['read_books']);
  const bad = (input, error) => assert.equal(b.run('set_role_area', { roleId: id, ...input }).error, error, JSON.stringify(input));
  bad({ area: 'buchhaltung' }, 'invalid_input');
  bad({ area: 'buchhaltung', word: 'lesen', export: true }, 'invalid_input');
  bad({ area: 'buchhaltung', word: 'bearbeiten' }, 'invalid_input');
  bad({ area: 'nirgends', word: 'lesen' }, 'invalid_input');
  bad({ area: 'aufgaben', export: true }, 'invalid_input');
  bad({ rights: { give: ['erfunden'] } }, 'unknown_capability');
  bad({ rights: { give: ['post'], take: ['post'] } }, 'invalid_input');
  bad({ rights: {} }, 'invalid_input');
  assert.equal(b.run('set_role_area', { roleId: 'owner', area: 'kasse', word: 'kein' }).error, 'builtin_fixed');
  assert.equal(b.run('set_role_area', { roleId: 'viewer', area: 'kasse', word: 'kein' }).error, 'builtin_fixed');
  assert.deepEqual(stored(b, id), ['read_books']);
});

test('a rename names no rights and leaves them; a new role without rights is refused', () => {
  const b = book();
  const id = role(b, 'Probe', ['read_books', 'post']);
  ok(b.run('define_role', { roleId: id, name: 'Aushilfe', idempotencyKey: 'rn' }));
  assert.equal(roleRow(b, id).name, 'Aushilfe');
  assert.deepEqual(sorted(stored(b, id)), ['post', 'read_books']);
  assert.equal(b.run('define_role', { name: 'Neu', idempotencyKey: 'rn2' }).error, 'invalid_input');
});

test('a shipped role nobody touched is changed from its shipped rights', () => {
  const b = book();
  const before = roleRow(b, 'bookkeeper').capabilities;
  const r = ok(b.run('set_role_area', { roleId: 'bookkeeper', area: 'zahlungen', word: 'lesen' }));
  assert.deepEqual(r.taken, ['pay']);
  assert.deepEqual(sorted(stored(b, 'bookkeeper')), sorted(before.filter((c) => c !== 'pay')));
});

// --- who may ------------------------------------------------------------------------------------------------------------

test('who may not define a role may not change one in words, copy one or change several people', () => {
  const b = book({ anna: 'bookkeeper' });
  const id = role(b, 'Probe', ['read_books']);
  const anna = b.as('anna');
  for (const [verb, input] of [
    ['set_role_area', { roleId: id, area: 'buchhaltung', word: 'freigeben' }],
    ['copy_role', { fromRoleId: id, name: 'Probe 2', idempotencyKey: 'c' }],
    ['set_members', { changes: [{ memberId: b.ids.anna, role: 'owner' }] }],
    ['role_history', { roleId: id }],
  ]) {
    const r = b.run(verb, input, anna);
    assert.equal(r.error, 'permission_denied', verb);
  }
  assert.deepEqual(stored(b, id), ['read_books']);
});

test('a manager never widens the own role, nor the own seat, in words or in a list of people', () => {
  const b = book({ mara: 'viewer', beat: 'viewer' });
  const id = role(b, 'Verwaltung', ['read_members', 'manage_members']);
  ok(b.run('set_role', { memberId: b.ids.mara, role: id }));
  const mara = b.as('mara');
  assert.equal(b.run('set_role_area', { roleId: id, area: 'zahlungen', word: 'freigeben' }, mara).error, 'self_bound');
  assert.equal(b.run('set_role_area', { roleId: id, rights: { give: ['pay'] } }, mara).error, 'self_bound');
  const rows = memberRows(b);
  const r = b.run('set_members', { changes: [{ memberId: b.ids.beat, role: 'bookkeeper' }, { memberId: b.ids.mara, role: 'bookkeeper' }] }, mara);
  assert.equal(r.error, 'self_bound');
  assert.equal(r.memberId, b.ids.mara);
  assert.deepEqual(memberRows(b), rows, 'all or nothing: beat is unchanged too');
  assert.equal(b.run('set_members', { changes: [{ memberId: b.ids.beat, role: 'owner' }] }, mara).error, 'owner_only');
});

test('the ceiling and the owner\'s bound hold in words as in define_role', () => {
  const b = book({ mara: 'viewer' });
  const mine = role(b, 'Verwaltung', ['read_members', 'manage_members', 'read_books']);
  ok(b.run('set_role', { memberId: b.ids.mara, role: mine }));
  const mara = b.as('mara');
  const other = role(b, 'Aushilfe', ['read_books', 'read_sales', 'pay']);
  // The owner took a right away: a manager does not give it back.
  ok(b.run('set_role_area', { roleId: other, area: 'zahlungen', word: 'lesen' }));
  assert.equal(b.run('set_role_area', { roleId: other, area: 'zahlungen', word: 'freigeben' }, mara).error, 'owner_only');
  set(b, 'access.grant_ceiling', 'own_rights');
  const third = role(b, 'Lager', ['read_books']);
  assert.equal(b.run('set_role_area', { roleId: third, area: 'buchhaltung', word: 'freigeben' }, mara).error, 'grant_exceeds_own_rights');
  assert.equal(b.run('copy_role', { fromRoleId: 'bookkeeper', name: 'Kopie', idempotencyKey: 'cc' }, mara).error, 'grant_exceeds_own_rights');
  assert.deepEqual(stored(b, third), ['read_books']);
});

test('the agent narrows and defines as today, and never grants: in words, by copy, over several people', () => {
  const b = book({ anna: 'bookkeeper', beat: 'bookkeeper' });
  // `run` calls the engine past the transport's dial: the judge is the subject here.
  const id = role(b, 'Aushilfe', ['read_books', 'post']);
  const widen = b.run('set_role_area', { roleId: id, area: 'buchhaltung', verwalten: true }, b.agent);
  assert.equal(widen.error, 'person_only', JSON.stringify(widen));
  assert.deepEqual(sorted(stored(b, id)), ['post', 'read_books']);
  ok(b.run('set_role_area', { roleId: id, area: 'buchhaltung', word: 'lesen' }, b.agent), 'narrowing');
  assert.deepEqual(stored(b, id), ['read_books']);
  ok(b.run('copy_role', { template: 'kasse', name: 'Kasse Laden', idempotencyKey: 'ag' }, b.agent), 'a new role, as define_role');
  const rows = memberRows(b);
  const mixed = b.run('set_members', { changes: [{ memberId: b.ids.anna, suspended: true }, { memberId: b.ids.beat, role: 'owner' }] }, b.agent);
  assert.equal(mixed.error, 'person_only');
  assert.deepEqual(memberRows(b), rows, 'one grant in the list refuses the whole list');
  ok(b.run('set_members', { changes: [{ memberId: b.ids.anna, suspended: true }, { memberId: b.ids.beat, suspended: true }] }, b.agent), 'a pause narrows');
  const back = b.run('set_members', { changes: [{ memberId: b.ids.anna, suspended: false }] }, b.agent);
  assert.equal(back.error, 'person_only', 'lifting a pause grants');
  set(b, 'access.agent_setup', 'person_only');
  assert.equal(b.run('copy_role', { template: 'leer', name: 'Leer', idempotencyKey: 'ag2' }, b.agent).error, 'person_only');
});

test('explain_permission predicts the agent\'s calls as the judge answers them', () => {
  const b = book({ anna: 'bookkeeper' });
  ok(b.run('set_agent_dial', { capability: 'customize', level: 'auto', idempotencyKey: 'dial' }));
  const id = role(b, 'Aushilfe', ['read_books', 'post']);
  const verdict = (verb, input) => ok(b.run('explain_permission', { verb, input: { workspaceId: b.workspaceId, ...input } }, b.agent)).verdict;
  assert.equal(verdict('set_role_area', { roleId: id, area: 'buchhaltung', verwalten: true }), 'refuse');
  assert.equal(verdict('set_role_area', { roleId: id, area: 'buchhaltung', word: 'lesen' }), 'execute');
  assert.equal(verdict('copy_role', { template: 'kasse', name: 'K', idempotencyKey: 'x' }), 'execute');
  assert.equal(verdict('set_members', { changes: [{ memberId: b.ids.anna, role: 'owner' }] }), 'refuse');
  assert.equal(verdict('set_members', { changes: [{ memberId: b.ids.anna, suspended: true }] }), 'execute');
});

test('nothing crosses into another workspace (§H-TENANT)', () => {
  const b = book({ anna: 'bookkeeper' });
  const id = role(b, 'Probe', ['read_books']);
  const other = mintWorkspace(b.deps, 'Andere Muster GmbH', 'ws-2').workspaceId;
  const there = (verb, input) => call(b.deps, verb, { workspaceId: other, ...input });
  assert.equal(there('set_role_area', { roleId: id, area: 'kasse', word: 'lesen' }).error, 'role_not_found');
  assert.equal(there('copy_role', { fromRoleId: id, name: 'Kopie', idempotencyKey: 'z' }).error, 'role_not_found');
  assert.equal(there('role_history', { roleId: id }).error, 'role_not_found');
  assert.equal(there('set_members', { changes: [{ memberId: b.ids.anna, role: 'viewer' }] }).error, 'member_not_found');
  assert.deepEqual(stored(b, id), ['read_books']);
});

// --- a role by copy, its origin and its history --------------------------------------------------------------------------

test('copy_role carries the rights, the blocked actions and the origin; a second call with the key adds no row', () => {
  const b = book();
  set(b, 'access.action_rights', 'on');
  const from = role(b, 'Einkauf', ['read_master_data', 'manage_master_data', 'contacts.merge']);
  ok(b.run('set_role_action_rights', { roleId: from, blocked: ['po_send'] }));
  const input = { fromRoleId: from, name: 'Einkauf 2', idempotencyKey: 'copy-1' };
  const made = ok(b.run('copy_role', input));
  assert.equal(ok(b.run('copy_role', input)).roleId, made.roleId, 'replayed');
  const rows = b.deps.store.db.prepare("SELECT COUNT(*) AS n FROM role_def WHERE workspace_id = ? AND name = 'Einkauf 2'").get(b.workspaceId).n;
  assert.equal(rows, 1);
  const copy = roleRow(b, made.roleId);
  assert.deepEqual(sorted(copy.capabilities), sorted(roleRow(b, from).capabilities));
  assert.deepEqual(copy.blockedByArea, { stammdaten: 1 }, 'a copy never holds more than its source');
  assert.deepEqual(copy.origin, { kind: 'role', id: from, differs: [] });
  assert.equal(copy.memberCount, 0);
  ok(b.run('set_role_area', { roleId: made.roleId, area: 'kasse', word: 'lesen' }));
  assert.deepEqual(roleRow(b, made.roleId).origin.differs, ['kasse']);
  assert.deepEqual(roleRow(b, from).origin, undefined, 'the source is untouched');
  ok(b.run('archive_role', { roleId: made.roleId, idempotencyKey: 'undo' }), 'the way back');
});

test('a template is copied by its words, and an unknown source is refused', () => {
  const b = book();
  const made = ok(b.run('copy_role', { template: 'revision', name: 'Revision Muster', idempotencyKey: 't1' }));
  assert.deepEqual(sorted(stored(b, made.roleId)), sorted(templateRights('revision')));
  assert.deepEqual(roleRow(b, made.roleId).origin, { kind: 'template', id: 'revision', differs: [] });
  assert.equal(b.run('copy_role', { template: 'chef', name: 'X', idempotencyKey: 't2' }).error, 'invalid_input');
  assert.equal(b.run('copy_role', { template: 'leer', fromRoleId: 'viewer', name: 'X', idempotencyKey: 't3' }).error, 'invalid_input');
  assert.equal(b.run('copy_role', { name: 'X', idempotencyKey: 't4' }).error, 'invalid_input');
  assert.equal(b.run('copy_role', { template: 'leer', name: '  ', idempotencyKey: 't5' }).error, 'invalid_input');
  const owner = ok(b.run('copy_role', { fromRoleId: 'owner', name: 'Alles', idempotencyKey: 't6' }), 'an owner may copy the owner\'s rights into a role');
  assert.equal(stored(b, owner.roleId).length, CAPABILITY_IDS.length);
});

test('under sod refuse a copy is judged with its own blocks, and a word that joins a pair is refused', () => {
  const b = book();
  set(b, 'access.action_rights', 'on');
  const from = role(b, 'Einkauf', ['read_books', 'post']);
  ok(b.run('set_role_action_rights', { roleId: from, blocked: ['approve_vendor_bill'] }));
  set(b, 'access.sod_mode', 'refuse');
  ok(b.run('copy_role', { fromRoleId: from, name: 'Einkauf 2', idempotencyKey: 's1' }), 'the block takes the pair apart, in the copy too');
  const r = b.run('set_role_area', { roleId: from, area: 'kontrolle', word: 'freigeben' });
  assert.equal(r.error, 'sod_conflict');
  assert.deepEqual(sorted(stored(b, from)), ['post', 'read_books']);
});

test('rights and blocked actions in one act: judged as they end, both or neither, and one way back', () => {
  const b = book({ mara: 'viewer' });
  set(b, 'access.action_rights', 'on');
  const id = role(b, 'Einkauf', ['read_books']);
  ok(b.run('set_role_action_rights', { roleId: id, blocked: ['po_send'] }));
  set(b, 'access.sod_mode', 'refuse');
  const blocks = () => ok(b.run('list_actions', { roleId: id })).blocked ?? [];
  const change = { roleId: id, rights: { give: ['post'], take: [], block: ['approve_vendor_bill'], unblock: ['po_send'] } };
  assert.equal(b.run('set_role_area', { roleId: id, rights: { give: ['post'] } }).error, 'sod_conflict', 'without its block the right joins a pair');
  assert.deepEqual([stored(b, id), blocks()], [['read_books'], ['po_send']], 'and nothing is stored');
  const before = auditCount(b);
  const r = ok(b.run('set_role_area', change), 'the end state holds no pair');
  assert.deepEqual([r.given, r.taken, r.blocked, r.unblocked], [['post'], [], ['approve_vendor_bill'], ['po_send']]);
  assert.deepEqual([sorted(stored(b, id)), blocks()], [['post', 'read_books'], ['approve_vendor_bill']]);
  assert.deepEqual(auditOf(b, id).slice(-2), ['update', 'set_action_rights']);
  assert.equal(auditCount(b), before + 2);
  assert.equal(ok(b.run('set_role_area', change)).changed, false, 'the same again writes nothing');
  assert.equal(auditCount(b), before + 2);
  ok(b.run('set_role_area', { roleId: id, rights: { give: r.taken, take: r.given, block: r.unblocked, unblock: r.blocked } }));
  assert.deepEqual([stored(b, id), blocks()], [['read_books'], ['po_send']], 'and back');
  ok(b.run('set_role_area', { roleId: id, rights: { block: ['po_cancel'] } }), 'an activity alone');
  assert.equal(auditOf(b, id).at(-1), 'set_action_rights');
  assert.equal(auditOf(b, id).at(-2), 'set_action_rights', 'no «update» where no right moved');
  assert.equal(b.run('set_role_area', { roleId: id, rights: { block: ['no_such_action'] } }).error, 'unknown_action');
  assert.equal(b.run('set_role_area', { roleId: id, rights: { block: ['po_send'], unblock: ['po_send'] } }).error, 'invalid_input');
});

test('an activity is freed only within the ceiling and the owner\'s bound, also beside a harmless right', () => {
  const b = book({ mara: 'viewer' });
  set(b, 'access.action_rights', 'on');
  set(b, 'access.self_binding', 'on');
  const mine = role(b, 'Verwaltung', ['read_members', 'manage_members', 'read_books']);
  ok(b.run('set_role', { memberId: b.ids.mara, role: mine }));
  const id = role(b, 'Buchen', ['post']);
  ok(b.run('set_role_action_rights', { roleId: id, blocked: ['post_entry'] }), 'the owner blocks it');
  const r = b.run('set_role_area', { roleId: id, rights: { give: ['read_books'], unblock: ['post_entry'] } }, b.as('mara'));
  assert.equal(r.error, 'owner_only', JSON.stringify(r));
  assert.deepEqual(stored(b, id), ['post'], 'neither half is stored');
  assert.deepEqual(ok(b.run('list_actions', { roleId: id })).blocked, ['post_entry']);
  assert.equal(b.run('set_role_area', { roleId: mine, rights: { block: ['post_entry'] } }, b.as('mara')).error, 'self_bound');
});

test('list_roles answers a role\'s conflicts only while the pairs are checked', () => {
  const b = book();
  const id = role(b, 'Beides', ['read_books', 'post', 'review']);
  assert.equal(roleRow(b, id).conflicts, undefined);
  set(b, 'access.sod_mode', 'warn');
  assert.ok(roleRow(b, id).conflicts.includes('post+review'));
  assert.equal(roleRow(b, 'owner').conflicts, undefined, 'the owner never conflicts');
});

test('the history says who and when from the audit log, newest first, and the list carries the last change', () => {
  const b = book({ mara: 'viewer' });
  assert.equal(roleRow(b, 'treuhaender').changedAt, undefined, 'nobody changed it');
  const mine = role(b, 'Verwaltung', ['read_members', 'manage_members']);
  ok(b.run('set_role', { memberId: b.ids.mara, role: mine }));
  const id = role(b, 'Probe', ['read_books']);
  const mara = b.as('mara');
  ok(b.run('set_role_area', { roleId: id, area: 'mwst', word: 'lesen' }, mara));
  const h = ok(b.run('role_history', { roleId: id }));
  assert.deepEqual(h.entries.map((e) => [e.action, e.actor]), [['update', mara.actor], ['create', 'studio']]);
  assert.equal(roleRow(b, id).changedBy, mara.actor);
  assert.equal(roleRow(b, id).changedAt, h.entries[0].at);
});

// --- several people ------------------------------------------------------------------------------------------------------

test('set_members changes everyone in one act, one audit row each, and `before` takes it back exactly', () => {
  const b = book({ anna: 'bookkeeper', beat: 'treuhaender', cleo: 'viewer' });
  ok(b.run('set_member_expiry', { memberId: b.ids.beat, expiresOn: '2999-06-30' }));
  const rows = memberRows(b);
  const changes = ['anna', 'beat', 'cleo'].map((k) => ({ memberId: b.ids[k], role: 'treuhaender', expiresOn: '2999-03-31' }));
  const r = ok(b.run('set_members', { changes }));
  assert.equal(r.changed, 3);
  for (const k of ['anna', 'beat', 'cleo']) {
    const row = memberRows(b).find((m) => m.id === b.ids[k]);
    assert.equal(row.role, 'treuhaender');
    assert.equal(row.expires_on, '2999-03-31');
  }
  assert.deepEqual(auditOf(b, b.ids.anna).slice(-2), ['set_role', 'set_expiry']);
  assert.deepEqual(auditOf(b, b.ids.beat).slice(-2), ['set_expiry', 'set_expiry'], 'beat already held the role: no row claims a change');
  const audits = auditCount(b);
  assert.equal(ok(b.run('set_members', { changes })).changed, 0, 'again: nothing');
  assert.equal(auditCount(b), audits);
  ok(b.run('set_members', { changes: r.before }));
  assert.deepEqual(memberRows(b), rows, 'each back to their own value');
});

test('set_members names the pairs a new role joins, and lifting a pause can be taken back with its note', () => {
  const b = book({ anna: 'bookkeeper' });
  set(b, 'access.sod_mode', 'warn');
  const both = role(b, 'Beides', ['read_books', 'post', 'review']);
  const r = ok(b.run('set_members', { changes: [{ memberId: b.ids.anna, role: both }] }));
  assert.ok(r.conflicts.includes('post+review'), JSON.stringify(r));
  ok(b.run('set_members', { changes: [{ memberId: b.ids.anna, suspended: true, reason: 'Ferien' }] }));
  const lifted = ok(b.run('set_members', { changes: [{ memberId: b.ids.anna, suspended: false }] }));
  assert.deepEqual(lifted.before, [{ memberId: b.ids.anna, suspended: true, reason: 'Ferien' }]);
  ok(b.run('set_members', { changes: lifted.before }));
  assert.equal(ok(b.run('list_members')).members.find((m) => m.memberId === b.ids.anna).suspendReason, 'Ferien');
});

test('the last owner is never lost, also not inside a list, and then nobody is changed', () => {
  const b = book({ anna: 'bookkeeper' });
  const list = ok(b.run('list_members')).members;
  const studio = list.find((m) => m.actorId === 'studio').memberId;
  const agent = list.find((m) => m.actorId === 'agent').memberId;
  ok(b.run('set_role', { memberId: agent, role: 'agent' }));
  const rows = memberRows(b);
  for (const change of [{ role: 'viewer' }, { suspended: true }, { expiresOn: '2999-01-31' }]) {
    const r = b.run('set_members', { changes: [{ memberId: b.ids.anna, ...change }, { memberId: studio, ...change }] });
    assert.equal(r.error, 'last_owner', JSON.stringify(change));
    assert.equal(r.memberId, studio);
    assert.deepEqual(memberRows(b), rows);
  }
  // Handing over in one act works in either order: the new owner is seated first.
  ok(b.run('set_members', { changes: [{ memberId: studio, role: 'viewer' }, { memberId: b.ids.anna, role: 'owner' }] }));
});

test('set_members refuses a malformed list before anything is written', () => {
  const b = book({ anna: 'bookkeeper' });
  const m = b.ids.anna;
  const rows = memberRows(b);
  for (const [changes, error] of [
    [[], 'invalid_input'],
    [[{ memberId: m }], 'invalid_input'],
    [[{ memberId: m, role: 'viewer' }, { memberId: m, role: 'agent' }], 'invalid_input'],
    [[{ memberId: m, role: 'nichtda' }], 'unknown_role'],
    [[{ memberId: m, expiresOn: '31.03.2027' }], 'invalid_input'],
    [[{ memberId: m, role: 'viewer' }, { memberId: 'mem_fehlt', role: 'viewer' }], 'member_not_found'],
  ]) {
    assert.equal(b.run('set_members', { changes }).error, error, JSON.stringify(changes));
  }
  assert.deepEqual(memberRows(b), rows);
});
