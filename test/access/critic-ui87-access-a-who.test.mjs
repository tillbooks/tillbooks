/**
 * Non-author probes of «Zugriff A» (US-A24.28, .29, .88): who may, in every writer (word, tick, single rights, copy,
 * several people, the way back, an approved Vorschlag, a rule, a token, the agent's seat); the last owner; the pairs; the
 * key and the trail. HELD: attacked and stood. REPAIRED: a finding of the report, red on e250302c6. Invented names only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let n = 0;
const key = () => `k${++n}`;
function served(deps, subject) {
  const id = resolveServedActor(deps.store, subject);
  return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
}
function book(people = {}) {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const run = (verb, input = {}, who = deps) => getAction(verb).run(who, { workspaceId, ...input });
  const must = (verb, input, who) => {
    const r = run(verb, input, who);
    assert.equal(r.ok, true, `${verb} ${JSON.stringify(r)}`);
    return r;
  };
  const ids = {};
  for (const [name, role] of Object.entries({ rita: 'viewer', ...people })) {
    const inv = must('invite_member', { email: `${name}@muster.example`, role, idempotencyKey: key() });
    assert.equal(getAction('accept_invite').run(served(deps, `${name}@muster.example`), { token: inv.token }).ok, true);
    ids[name] = inv.memberId;
  }
  const db = deps.store.db;
  const members = must('list_members').members;
  ids.studio = members.find((m) => m.actorId === 'studio').memberId;
  ids.agent = members.find((m) => m.actorId === 'agent').memberId;
  return {
    deps, workspaceId, run, must, ids, db,
    as: (name) => served(deps, `${name}@muster.example`),
    rest: (verb, input, who = { ...deps, actor: 'agent' }) => handleRest(verb, { workspaceId, ...input }, who).body,
    role: (name, capabilities) => must('define_role', { name, capabilities, idempotencyKey: key() }).roleId,
    set: (k, value) => must('settings_set', { key: k, value, idempotencyKey: key() }),
    rights: (id) => JSON.parse(db.prepare('SELECT capabilities_json AS j FROM role_def WHERE workspace_id = ? AND id = ?').get(workspaceId, id).j).sort(),
    /** Everything access knows, the trail included: a refusal leaves all of it as it was. */
    all: () =>
      JSON.stringify(
        ['role_def', 'role_action_right', 'workspace_member', 'member_owner_bound', 'role_owner_bound', 'audit_log'].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()),
      ),
  };
}
/** A manager who may change access, holds the ceiling, and holds `extra` beside it. */
function managed(extra, people = {}) {
  const b = book({ mara: 'viewer', ...people });
  const mine = b.role('Verwaltung', ['read_members', 'manage_members', ...extra]);
  b.must('set_role', { memberId: b.ids.mara, role: mine });
  b.set('access.grant_ceiling', 'own_rights');
  return { ...b, mine, mara: b.as('mara') };
}

test('HELD the ceiling, in every writer, the borrowed right included, and a refusal writes nothing', () => {
  const b = managed(['read_books', 'read_sales']);
  const x = b.role('Aushilfe', ['read_books']);
  const strong = b.role('Zahlen', ['read_sales', 'pay']);
  b.must('set_role_area', { roleId: strong, area: 'zahlungen', word: 'lesen' }, b.mara);
  const before = b.all();
  const refused = (verb, input, codes = ['grant_exceeds_own_rights']) => {
    const r = b.run(verb, input, b.mara);
    assert.ok(codes.includes(r.error), `${verb} ${JSON.stringify(input)}: ${JSON.stringify(r)}`);
    assert.equal(b.all(), before, `${verb} ${JSON.stringify(input)} wrote something`);
  };
  refused('set_role_area', { roleId: x, area: 'buchhaltung', word: 'freigeben' });
  refused('set_role_area', { roleId: x, area: 'buchhaltung', export: true });
  refused('set_role_area', { roleId: x, area: 'abgleich', word: 'lesen' });
  refused('set_role_area', { roleId: x, rights: { give: ['post'], take: ['read_books'] } });
  refused('set_role_area', { roleId: strong, rights: { give: ['pay'] } });
  refused('copy_role', { fromRoleId: 'bookkeeper', name: 'K', idempotencyKey: key() });
  refused('copy_role', { fromRoleId: 'owner', name: 'K', idempotencyKey: key() });
  refused('copy_role', { template: 'kasse', name: 'K', idempotencyKey: key() });
  refused('set_members', { changes: [{ memberId: b.ids.rita, role: x }, { memberId: b.ids.rita, role: 'bookkeeper' }] }, ['invalid_input']);
  refused('set_members', { changes: [{ memberId: b.ids.rita, role: 'bookkeeper' }] });
  refused('set_members', { changes: [{ memberId: b.ids.rita, role: x }, { memberId: b.ids.mara, expiresOn: '2999-01-01' }] }, ['self_bound']);
  refused('set_members', { changes: [{ memberId: b.ids.rita, role: x }, { memberId: b.ids.studio, suspended: true }] }, ['owner_only']);
  refused('set_members', { changes: [{ memberId: b.ids.rita, role: 'owner' }] }, ['owner_only']);
  refused('set_role_area', { roleId: b.mine, area: 'zahlungen', word: 'freigeben' }, ['self_bound']);
  for (const fixed of ['owner', 'viewer']) refused('set_role_area', { roleId: fixed, rights: { take: ['read_books'] } }, ['builtin_fixed']);
  // A copy of one's own role is no way round it: the caller's own role stays bound and the copy holds no more.
  const copy = b.must('copy_role', { fromRoleId: b.mine, name: 'Verwaltung 2', idempotencyKey: key() }, b.mara);
  assert.deepEqual(b.rights(copy.roleId), b.rights(b.mine));
  assert.equal(b.run('set_role_area', { roleId: copy.roleId, area: 'kasse', word: 'lesen' }, b.mara).error, 'grant_exceeds_own_rights');
});

test('HELD a manager whose own role is blocked copies only with the blocks, also while the layer is off', () => {
  const b = managed(['read_books', 'post']);
  const src = b.role('Buchen', ['read_books', 'post']);
  b.must('set_role_action_rights', { roleId: b.mine, blocked: ['approve_vendor_bill'] });
  const r = b.run('copy_role', { fromRoleId: src, name: 'K', idempotencyKey: key() }, b.mara);
  assert.equal(r.error, 'grant_exceeds_own_rights');
  assert.deepEqual(r.blocks, ['approve_vendor_bill']);
  b.must('set_role_action_rights', { roleId: src, blocked: ['approve_vendor_bill', 'post_entry'] });
  const copy = b.must('copy_role', { fromRoleId: src, name: 'K', idempotencyKey: key() }, b.mara);
  assert.deepEqual(b.must('list_actions', { roleId: copy.roleId }).blocked, ['approve_vendor_bill', 'post_entry']);
});

test('HELD the last owner, in every way out, beside a paused and an expired owner, and nobody is changed', () => {
  const b = book({ anna: 'owner', beat: 'owner', cleo: 'bookkeeper' });
  b.must('set_members', { changes: [{ memberId: b.ids.agent, role: 'agent' }, { memberId: b.ids.anna, suspended: true }, { memberId: b.ids.beat, expiresOn: '2020-01-01' }] });
  const before = b.all();
  for (const change of [{ role: 'viewer' }, { suspended: true }, { expiresOn: '2999-01-01' }, { expiresOn: '2020-01-01' }]) {
    const r = b.run('set_members', { changes: [{ memberId: b.ids.cleo, role: 'treuhaender' }, { memberId: b.ids.studio, ...change }] });
    assert.equal(r.error, 'last_owner', JSON.stringify(change));
    assert.equal(r.memberId, b.ids.studio);
    assert.equal(b.all(), before);
  }
  for (const other of [{ role: 'owner', suspended: true }, { role: 'owner', expiresOn: '2999-01-01' }]) {
    const r = b.run('set_members', { changes: [{ memberId: b.ids.studio, role: 'viewer' }, { memberId: b.ids.cleo, ...other }] });
    assert.equal(r.error, 'last_owner', `handed to somebody ${JSON.stringify(other)}`);
    assert.equal(b.all(), before);
  }
  b.must('set_members', { changes: [{ memberId: b.ids.studio, role: 'viewer' }, { memberId: b.ids.anna, suspended: false }] });
});

test('HELD the pairs, warn and refuse, when a borrowed right or a tick\'s reading completes the pair', () => {
  const b = book({ anna: 'viewer' });
  b.set('access.sod_rules', 'read_books+manage_agent_dial, read_master_data+post, read_books+pay');
  const both = b.role('Beides', ['read_books', 'pay']);
  const cases = [
    [[], { area: 'agent', word: 'freigeben' }, 'read_books+manage_agent_dial'],
    [['post'], { area: 'belege', word: 'lesen' }, 'read_master_data+post'],
    [['pay'], { area: 'buchhaltung', export: true }, 'read_books+pay'],
    [['pay'], { rights: { give: ['read_books'] } }, 'read_books+pay'],
  ];
  for (const mode of ['warn', 'refuse']) {
    b.set('access.sod_mode', mode);
    for (const [rights, act, pair] of cases) {
      const id = b.role('Probe', rights);
      const r = b.run('set_role_area', { roleId: id, ...act });
      assert.equal(r.ok, mode === 'warn', `${mode} ${JSON.stringify(act)}`);
      assert.deepEqual(r.conflicts, [pair]);
      if (mode === 'refuse') assert.deepEqual(b.rights(id), rights);
    }
    const copy = b.run('copy_role', { fromRoleId: both, name: 'K', idempotencyKey: key() });
    assert.deepEqual([copy.ok, copy.conflicts], [mode === 'warn', ['read_books+pay']]);
    if (mode === 'warn') {
      const many = b.must('set_members', { changes: [{ memberId: b.ids.rita, role: both }] });
      assert.deepEqual(many.conflicts, ['read_books+pay'], 'several people: the pair is named too');
      b.must('set_members', { changes: many.before });
      continue;
    }
    const before = b.all();
    const many = b.run('set_members', { changes: [{ memberId: b.ids.rita, role: 'agent' }, { memberId: b.ids.anna, role: both }] });
    assert.equal(many.error, 'sod_conflict');
    assert.equal(b.all(), before);
  }
});

test('HELD a token, a rule and the agent\'s seat; an approved Vorschlag is judged as the person who approves it', () => {
  const b = managed(['read_books', 'manage_agent_dial']);
  b.must('set_agent_dial', { capability: 'customize', level: 'ask', idempotencyKey: key() });
  const id = b.role('Aushilfe', ['read_books']);
  const token = b.must('mint_api_token', { label: 'Muster', expiresInDays: 5, idempotencyKey: key() });
  for (const [verb, input] of [
    ['set_role_area', { roleId: id, area: 'buchhaltung', word: 'freigeben' }],
    ['copy_role', { template: 'leer', name: 'K', idempotencyKey: key() }],
    ['set_members', { changes: [{ memberId: b.ids.rita, role: 'bookkeeper' }] }],
  ]) {
    const before = b.all();
    assert.equal(b.run(verb, input, { ...b.deps, actor: `token:${token.id}` }).error, 'person_only', verb);
    const rule = b.run('create_automation_rule', { name: 'R', trigger: { event: 'invoice.issued' }, action: { tool: verb, inputTemplate: input }, idempotencyKey: key() });
    assert.equal(rule.error, 'action_not_automatable', verb);
    assert.equal(b.all(), before);
  }
  const widen = b.rest('set_role_area', { roleId: id, area: 'buchhaltung', word: 'freigeben' });
  assert.equal(widen.drafted, true);
  assert.deepEqual(b.rights(id), ['read_books']);
  assert.equal(b.run('approve_drafted_action', { actionId: widen.actionId }, b.mara).error, 'grant_exceeds_own_rights');
  assert.deepEqual(b.rights(id), ['read_books']);
  b.must('archive_role', { roleId: id, idempotencyKey: key() });
  assert.equal(b.run('approve_drafted_action', { actionId: widen.actionId }).error, 'role_not_found', 'archived in between');
  assert.deepEqual(b.rights(id), ['read_books']);
  const given = b.role('Kasse Laden', ['cash.read']);
  const many = b.rest('set_members', { changes: [{ memberId: b.ids.rita, role: given }] });
  b.must('archive_role', { roleId: given, idempotencyKey: key() });
  assert.equal(b.run('approve_drafted_action', { actionId: many.actionId }).error, 'unknown_role');
});

test('HELD one key, one role; the trail names the act, stays in its book, and is closed to somebody who may not read access', () => {
  const b = book({ anna: 'bookkeeper' });
  const other = mintWorkspace(b.deps, 'Andere Muster GmbH', 'ws-2').workspaceId;
  const there = (verb, input) => getAction(verb).run(b.deps, { workspaceId: other, ...input });
  const input = { template: 'kasse', name: 'Kasse Muster', idempotencyKey: 'eins' };
  const first = b.must('copy_role', input);
  const before = b.all();
  assert.deepEqual(b.must('copy_role', input), first);
  assert.equal(b.run('copy_role', { ...input, template: 'revision' }).error, 'idempotency_key_conflict');
  assert.equal(b.all(), before);
  assert.notEqual(there('copy_role', input).roleId, first.roleId, 'the key belongs to its book');
  b.must('set_role_area', { roleId: 'bookkeeper', area: 'zahlungen', word: 'lesen' });
  b.must('set_role_area', { roleId: 'bookkeeper', area: 'zahlungen', word: 'lesen' });
  const mine = b.must('role_history', { roleId: 'bookkeeper' });
  assert.deepEqual(mine.entries.map((e) => Object.keys(e).sort().join()), ['action,actor,at'], 'one act, one row, no right named');
  assert.deepEqual(there('role_history', { roleId: 'bookkeeper' }).entries, [], 'the same shipped role in another book');
  assert.equal(there('list_roles', {}).roles.find((r) => r.id === 'bookkeeper').changedAt, undefined);
  assert.equal(there('role_history', { roleId: first.roleId }).error, 'role_not_found');
  assert.equal(b.run('role_history', { roleId: 'bookkeeper' }, b.as('anna')).error, 'permission_denied');
});

test('HELD 120 random lists of people: all or nothing, one anchor always stays, and `before` restores every row', (t) => {
  const make = () => book({ anna: 'owner', beat: 'bookkeeper', cleo: 'treuhaender', dora: 'viewer' });
  let b = make();
  let seed = 7;
  const pick = (xs) => xs[((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >>> 8) % xs.length];
  const rows = () => JSON.stringify(b.db.prepare('SELECT id, role, suspended_at IS NOT NULL AS p, expires_on FROM workspace_member ORDER BY id').all());
  const people = ['anna', 'beat', 'cleo', 'dora', 'rita', 'agent'];
  const seen = { done: 0, refused: 0, own: 0, back: 0 };
  for (let i = 0; i < 120; i++) {
    const changes = people.filter(() => pick([true, false])).map((p) => ({
      memberId: b.ids[p],
      role: pick(['owner', 'viewer', 'bookkeeper', 'treuhaender']),
      ...(pick([true, false]) ? { expiresOn: pick([null, '2020-01-01', '2999-01-01']) } : {}),
      ...(pick([true, false]) ? { suspended: pick([true, false]) } : {}),
    }));
    if (pick([1, 2, 3, 4]) === 1) changes.push({ memberId: b.ids.studio, suspended: true });
    if (changes.length === 0) continue;
    const before = rows();
    const trail = b.all();
    const r = b.run('set_members', { changes });
    const anchors = JSON.parse(rows()).filter((m) => m.role === 'owner' && m.p === 0 && m.expires_on === null).length;
    assert.ok(anchors > 0, JSON.stringify(changes));
    if (r.ok !== true) {
      assert.equal(b.all(), trail, `${r.error} wrote something`);
      seen.refused += 1;
      continue;
    }
    seen.done += 1;
    if (JSON.parse(rows()).find((m) => m.id === b.ids.studio).p === 1) {
      // The caller paused the own seat and cannot take it back: go on in a new book.
      seen.own += 1;
      b = make();
      continue;
    }
    if (r.before.length === 0) continue;
    b.must('set_members', { changes: r.before });
    seen.back += 1;
    assert.equal(rows(), before, `${JSON.stringify(changes)}: and back`);
  }
  assert.ok(seen.back > 40 && seen.refused > 0 && seen.own > 0, JSON.stringify(seen));
  t.diagnostic(JSON.stringify(seen));
});

// --- the findings ----------------------------------------------------------------------------------------------------

test('REPAIRED L1: a proposal nobody could approve is none, for a copy and for a new role without rights as well', () => {
  const b = book();
  b.must('set_agent_dial', { capability: 'customize', level: 'ask', idempotencyKey: key() });
  const drafted = [];
  for (const [verb, input] of [
    ['copy_role', { fromRoleId: 'role_fehlt', name: 'K' }],
    ['copy_role', { template: 'chef', name: 'K' }],
    ['copy_role', { template: 'leer', name: ' ' }],
    ['define_role', { name: 'Neu' }],
  ]) {
    if (b.rest(verb, { ...input, idempotencyKey: key() }).drafted === true) drafted.push(`${verb} ${JSON.stringify(input)}`);
  }
  assert.deepEqual(drafted, []);
});

test('REPAIRED L2: a handover in one act works in either order, also when both name «ohne Enddatum»', () => {
  const b = book({ anna: 'viewer' });
  b.must('set_role', { memberId: b.ids.agent, role: 'agent' });
  b.must('set_members', { changes: [{ memberId: b.ids.studio, role: 'viewer', expiresOn: null }, { memberId: b.ids.anna, role: 'owner', expiresOn: null }] });
});

test('REPAIRED L3: the answer names every area that reads differently, a tick included', () => {
  const b = book();
  const id = b.role('Verwaltung', []);
  const r = b.must('set_role_area', { roleId: id, rights: { give: ['manage_members'] } });
  assert.deepEqual(r.areas.map((a) => a.area), ['zugriff'], 'the role now manages access and `areas` says nothing changed');
});
