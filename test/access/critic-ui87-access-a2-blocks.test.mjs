/**
 * Non-author probes, round 2 of «Zugriff A»: `set_role_area` changes rights AND blocked actions in one act, `set_members`
 * carries a note, `copy_role` and `define_role` are checked before a Vorschlag. HELD: attacked and stood. REPAIRED: a finding of
 * the report, red on 5090ae35e. Invented names only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { CAPABILITY_FOR_ACTION } from '../../dist/core/access/actionCapabilities.js';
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
    assert.equal(r.ok, true, `${verb} ${JSON.stringify(input)} ${JSON.stringify(r)}`);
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
  for (const a of ['studio', 'agent']) ids[a] = members.find((m) => m.actorId === a).memberId;
  return {
    deps, workspaceId, run, must, ids, db,
    as: (name) => served(deps, `${name}@muster.example`),
    agent: { ...deps, actor: 'agent' },
    rest: (verb, input, who = { ...deps, actor: 'agent' }) => handleRest(verb, { workspaceId, ...input }, who).body,
    role: (name, capabilities) => must('define_role', { name, capabilities, idempotencyKey: key() }).roleId,
    set: (k, value) => must('settings_set', { key: k, value, idempotencyKey: key() }),
    rights: (id) => JSON.parse(db.prepare('SELECT capabilities_json AS j FROM role_def WHERE workspace_id = ? AND id = ?').get(workspaceId, id).j).sort(),
    blocks: (id) => db.prepare('SELECT action FROM role_action_right WHERE workspace_id = ? AND role_id = ? ORDER BY action').all(workspaceId, id).map((r) => r.action),
    audit: (id) => db.prepare("SELECT action FROM audit_log WHERE entity_kind = 'role_def' AND entity_id = ? ORDER BY rowid").all(id).map((r) => r.action),
    all: () => JSON.stringify(['role_def', 'role_action_right', 'workspace_member', 'member_owner_bound', 'role_owner_bound', 'audit_log'].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all())),
  };
}
let seed = 11;
const rnd = (m) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >>> 8) % m;
const some = (xs, p) => xs.filter(() => rnd(100) < p);

// Rights with a plainly keyed action each, so the oracle can say from the table on disk what a role could run.
const CAPS = ['read_books', 'post', 'pay', 'read_sales', 'issue', 'manage_master_data', 'read_master_data', 'review'];
const ACTS = CAPS.flatMap((c) => Object.keys(CAPABILITY_FOR_ACTION).filter((a) => CAPABILITY_FOR_ACTION[a] === c).slice(0, 2));
const runs = (caps, blocks, a) => caps.includes(CAPABILITY_FOR_ACTION[a]) && !blocks.includes(a);

test('HELD 500 random acts of a manager on rights and blocks together: nothing beyond the own rights and the owner\'s bound; back is exact', (t) => {
  const seen = { ok: 0, ceiling: 0, owner: 0, back: 0 };
  for (let round = 0; round < 10; round++) {
    const b = book({ mara: 'viewer' });
    b.set('access.action_rights', 'on');
    // Every other round without the owner's bound, so that the ceiling alone has to hold.
    const bound = round % 2 === 0;
    b.set('access.self_binding', bound ? 'on' : 'off');
    const myCaps = some(CAPS, 65);
    const mine = b.role('Verwaltung', ['read_members', 'manage_members', ...myCaps]);
    const myBlocks = some(ACTS, 25);
    if (myBlocks.length > 0) b.must('set_role_action_rights', { roleId: mine, blocked: myBlocks });
    b.must('set_role', { memberId: b.ids.mara, role: mine });
    b.set('access.grant_ceiling', 'own_rights');
    const mara = b.as('mara');
    for (let i = 0; i < 50; i++) {
      const id = b.role(`R${i}`, some(CAPS, 50));
      const held = some(ACTS, 30);
      // Blocking is the owner's own narrowing, which is what a bound is made of.
      if (held.length > 0) b.must('set_role_action_rights', { roleId: id, blocked: held });
      const was = { caps: b.rights(id), blocks: b.blocks(id) };
      const give = some(CAPS, 25);
      const take = some(CAPS.filter((c) => !give.includes(c)), 25);
      const block = some(ACTS, 15);
      const unblock = some(ACTS.filter((a) => !block.includes(a)), 25);
      if (give.length + take.length + block.length + unblock.length === 0) continue;
      const all = b.all();
      const r = b.run('set_role_area', { roleId: id, rights: { give, take, block, unblock } }, mara);
      const now = { caps: b.rights(id), blocks: b.blocks(id) };
      if (!r.ok) {
        assert.equal(b.all(), all, `${r.error} wrote something`);
        assert.ok(['owner_only', 'grant_exceeds_own_rights'].includes(r.error), JSON.stringify(r));
        seen[r.error === 'owner_only' ? 'owner' : 'ceiling'] += 1;
        continue;
      }
      seen.ok += 1;
      const want = { caps: [...new Set([...was.caps.filter((c) => !take.includes(c)), ...give])].sort(), blocks: [...new Set([...was.blocks.filter((a) => !unblock.includes(a)), ...block])].sort() };
      assert.deepEqual(now, want);
      const newly = ACTS.filter((a) => runs(now.caps, now.blocks, a) && !runs(was.caps, was.blocks, a));
      for (const a of newly) assert.ok(runs(myCaps, myBlocks, a), `${a} freed, and the manager cannot run it`);
      if (bound && held.length > 0) {
        const narrower = now.caps.every((c) => was.caps.includes(c)) && was.blocks.every((a) => now.blocks.includes(a));
        assert.ok(narrower, 'the owner bound this role: a manager may only narrow it');
      }
      assert.deepEqual([r.given, r.taken, r.blocked ?? [], r.unblocked ?? []].map((x) => [...x].sort()), [
        now.caps.filter((c) => !was.caps.includes(c)), was.caps.filter((c) => !now.caps.includes(c)),
        now.blocks.filter((a) => !was.blocks.includes(a)), was.blocks.filter((a) => !now.blocks.includes(a)),
      ]);
      if (r.changed) {
        b.must('set_role_area', { roleId: id, rights: { give: r.taken, take: r.given, block: r.unblocked ?? [], unblock: r.blocked ?? [] } });
        assert.deepEqual({ caps: b.rights(id), blocks: b.blocks(id) }, was, 'and back');
        seen.back += 1;
      }
    }
  }
  t.diagnostic(JSON.stringify(seen));
  assert.ok(seen.ok > 30 && seen.ceiling > 30 && seen.owner > 30, JSON.stringify(seen));
});

test('HELD the agent\'s seat: only what narrows, and explain_permission says beforehand what the judge says', (t) => {
  const b = book();
  b.set('access.action_rights', 'on');
  b.must('set_agent_dial', { capability: 'customize', level: 'auto', idempotencyKey: key() });
  const seen = { passed: 0, person: 0, bound: 0 };
  for (let i = 0; i < 150; i++) {
    const id = b.role(`R${i}`, some(CAPS, 50));
    const held = some(ACTS, 35);
    if (held.length > 0) b.must('set_role_action_rights', { roleId: id, blocked: held });
    const was = { caps: b.rights(id), blocks: b.blocks(id) };
    const give = some(CAPS, 6);
    const input = { roleId: id, rights: { give, take: some(CAPS.filter((c) => !give.includes(c)), 30), block: some(ACTS.slice(0, 8), 20), unblock: some(ACTS.slice(8), 15) } };
    if (Object.values(input.rights).flat().length === 0) continue;
    const said = b.run('explain_permission', { verb: 'set_role_area', input }, b.agent);
    const all = b.all();
    const r = b.rest('set_role_area', input);
    if (r.ok) {
      const now = { caps: b.rights(id), blocks: b.blocks(id) };
      for (const a of ACTS) assert.ok(!runs(now.caps, now.blocks, a) || runs(was.caps, was.blocks, a), `the agent freed ${a}`);
      assert.equal(said.verdict, 'execute', JSON.stringify(said));
      seen.passed += 1;
    } else if (r.error === 'owner_only') {
      // OLD: explain_permission reads the agent's passage, not the owner's bound on the role; the single verb the same.
      assert.equal(said.verdict, 'execute');
      const single = { roleId: id, blocked: was.blocks.filter((a) => !input.rights.unblock.includes(a)) };
      const gated = b.run('explain_permission', { verb: 'set_role_action_rights', input: single }, b.agent);
      if (gated.verdict === 'execute') assert.equal(b.rest('set_role_action_rights', single).error, 'owner_only');
      seen.bound += 1;
    } else {
      assert.equal(r.error, 'person_only', JSON.stringify(r));
      assert.equal(said.verdict, 'refuse', `${JSON.stringify(input)} ${JSON.stringify(said)}`);
      assert.equal(b.all(), all);
      seen.person += 1;
    }
  }
  t.diagnostic(JSON.stringify(seen));
  assert.ok(seen.passed > 20 && seen.person > 20, JSON.stringify(seen));
});

test('HELD a token and a rule free no activity; a Vorschlag that frees one is judged as whoever approves it', () => {
  const b = book({ mara: 'viewer' });
  b.set('access.action_rights', 'on');
  const id = b.role('Buchen', ['read_books', 'post']);
  b.must('set_role_action_rights', { roleId: id, blocked: ['post_entry'] });
  const mine = b.role('Verwaltung', ['read_members', 'manage_members', 'manage_agent_dial', 'read_books']);
  b.must('set_role', { memberId: b.ids.mara, role: mine });
  b.must('set_agent_dial', { capability: 'customize', level: 'ask', idempotencyKey: key() });
  const free = { roleId: id, rights: { unblock: ['post_entry'] } };
  const token = b.must('mint_api_token', { label: 'Muster', expiresInDays: 5, idempotencyKey: key() });
  assert.equal(b.run('set_role_area', free, { ...b.deps, actor: `token:${token.id}` }).error, 'person_only');
  assert.equal(b.run('create_automation_rule', { name: 'R', trigger: { event: 'invoice.issued' }, action: { tool: 'set_role_area', inputTemplate: free }, idempotencyKey: key() }).error, 'action_not_automatable');
  const drafted = b.rest('set_role_area', free);
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  const all = b.all();
  assert.equal(b.run('approve_drafted_action', { actionId: drafted.actionId }, b.as('mara')).error, 'owner_only');
  assert.equal(b.all(), all, 'nothing written');
  b.must('approve_drafted_action', { actionId: drafted.actionId });
  assert.deepEqual(b.blocks(id), []);
});

test('HELD a refusal seeds no shipped role: called alone, inside another transaction, and by an approved Vorschlag', () => {
  const b = book();
  b.set('access.sod_mode', 'refuse');
  b.must('set_agent_dial', { capability: 'customize', level: 'ask', idempotencyKey: key() });
  const roles = () => b.db.prepare('SELECT count(*) AS n FROM role_def').get().n;
  const input = { roleId: 'bookkeeper', rights: { give: ['review'], block: ['approve_vendor_bill'] } };
  assert.equal(roles(), 0);
  const drafted = b.rest('set_role_area', input);
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  const all = b.all();
  assert.equal(b.run('set_role_area', input).error, 'sod_conflict');
  b.deps.store.tx(() => assert.equal(b.run('set_role_area', input).error, 'sod_conflict'));
  assert.equal(b.run('approve_drafted_action', { actionId: drafted.actionId }).error, 'sod_conflict');
  assert.equal(b.all(), all);
});

test('HELD the tenant: a block is stored, read and lifted in its own book only', () => {
  const b = book();
  const other = mintWorkspace(b.deps, 'Andere Muster GmbH', 'ws-2').workspaceId;
  const there = (verb, input) => getAction(verb).run(b.deps, { workspaceId: other, ...input });
  assert.equal(there('set_role_area', { roleId: 'bookkeeper', rights: { block: ['post_entry'] } }).ok, true);
  b.must('set_role_area', { roleId: 'bookkeeper', rights: { block: ['post_entry', 'po_send'] } });
  b.must('set_role_area', { roleId: 'bookkeeper', rights: { unblock: ['post_entry'] } });
  assert.deepEqual(b.blocks('bookkeeper'), ['po_send']);
  assert.deepEqual(there('list_actions', { roleId: 'bookkeeper' }).blocked, ['post_entry']);
  const own = b.role('Eigene', ['read_books']);
  assert.equal(there('set_role_area', { roleId: own, rights: { block: ['po_send'] } }).error, 'role_not_found');
});

test('HELD the pre-draft checks refuse only what the act itself refuses, and say nothing to somebody without the right', () => {
  const b = book({ anna: 'bookkeeper' });
  b.must('set_agent_dial', { capability: 'customize', level: 'ask', idempotencyKey: key() });
  const id = b.role('Eigene', ['read_books']);
  const gone = b.role('Alt', ['read_books']);
  b.must('archive_role', { roleId: gone, idempotencyKey: key() });
  const cases = [
    ['define_role', { roleId: id, name: 'Neu' }], ['define_role', { roleId: 'bookkeeper', capabilities: ['read_books'] }], ['define_role', { name: 'Leer', capabilities: [] }],
    ['define_role', { roleId: gone, name: 'X' }], ['define_role', { roleId: 'viewer', name: 'X' }], ['define_role', { name: 'X' }], ['define_role', { name: 'X', capabilities: ['nope'] }],
    ['define_role', { capabilities: ['read_books'] }], ['define_role', { roleId: 'nope', capabilities: [] }],
    ['copy_role', { fromRoleId: 'owner', name: 'K' }], ['copy_role', { fromRoleId: 'viewer', name: 'K' }], ['copy_role', { template: 'leer', name: 'K' }], ['copy_role', { fromRoleId: gone, name: 'K' }], ['copy_role', { name: 'K' }],
  ];
  const differs = [];
  for (const [verb, input] of cases) {
    const draft = b.rest(verb, { ...input, idempotencyKey: key() });
    const direct = b.run(verb, { ...input, idempotencyKey: key() });
    if ((draft.drafted === true) !== (direct.ok === true)) differs.push([verb, input, draft.error ?? 'drafted', direct.error ?? 'ok']);
    if (draft.drafted !== true && direct.ok !== true) assert.equal(draft.error, direct.error, `${verb} ${JSON.stringify(input)}`);
  }
  assert.deepEqual(differs, [], 'REPAIRED R2-4: draft and act agree, on an archived role too');
  for (const who of [b.as('anna'), b.as('rita')]) {
    for (const [verb, input] of cases) assert.equal(b.run(verb, { ...input, idempotencyKey: key() }, who).error, 'permission_denied');
  }
  b.must('set_role', { memberId: b.ids.agent, role: 'viewer' });
  for (const [verb, input] of cases) assert.equal(b.rest(verb, { ...input, idempotencyKey: key() }).error, 'permission_denied', `${verb} ${JSON.stringify(input)}`);
});

test('HELD a refused copy gives its key back (L6), a done one keeps it, also when a Vorschlag is approved again', () => {
  const b = book();
  b.set('access.sod_mode', 'refuse');
  const input = { fromRoleId: 'bookkeeper', name: 'Kopie', idempotencyKey: 'eins' };
  const all = b.all();
  assert.equal(b.run('copy_role', input).error, 'sod_conflict');
  assert.equal(b.all(), all);
  b.set('access.sod_mode', 'warn');
  const first = b.must('copy_role', input);
  b.set('access.sod_mode', 'refuse');
  assert.deepEqual(b.must('copy_role', input), first);
  b.must('set_agent_dial', { capability: 'customize', level: 'ask', idempotencyKey: key() });
  const drafted = b.rest('copy_role', { ...input, name: 'Kopie 2', idempotencyKey: 'zwei' });
  assert.equal(b.run('approve_drafted_action', { actionId: drafted.actionId }).error, 'sod_conflict');
  b.set('access.sod_mode', 'warn');
  b.must('approve_drafted_action', { actionId: drafted.actionId });
  assert.equal(b.must('list_roles').roles.filter((r) => r.name.startsWith('Kopie')).length, 2);
});

test('REPAIRED R2-1: under refuse a role that holds a pair is narrowed, blocked and renamed, and joins no further pair', () => {
  const b = book();
  b.set('access.action_rights', 'on');
  b.set('access.sod_mode', 'refuse');
  const change = (rights) => b.run('set_role_area', { roleId: 'treuhaender', rights });
  assert.equal(change({ block: ['po_send'] }).ok, true);
  assert.equal(change({ block: ['approve_vendor_bill'] }).ok, true, 'one of its two pairs is gone');
  const again = change({ unblock: ['approve_vendor_bill'] });
  assert.equal(again.error, 'sod_conflict', 'and is not joined again');
  assert.equal(again.conflicts.length, 1, 'only the pair the act joins is named');
  assert.equal(change({ take: ['review'] }).ok, true, 'L7: a pair holder loses a right');
  b.must('define_role', { roleId: 'treuhaender', name: 'Treuhand Muster', idempotencyKey: key() });
  const pairs = b.must('list_roles').roles.find((r) => r.id === 'treuhaender').conflicts ?? [];
  assert.equal(change({ give: ['review'], take: ['read_books'] }).error, 'sod_conflict', `a pair joined while another right goes: ${pairs}`);
  // An assignment hands out the whole role: every pair counts, held before or not.
  const both = b.role('Rein', ['read_books']);
  b.set('access.sod_mode', 'off');
  b.must('set_role_area', { roleId: both, rights: { give: ['post', 'review'] } });
  b.set('access.sod_mode', 'refuse');
  assert.equal(b.run('set_role', { memberId: b.ids.agent, role: both }).error, 'sod_conflict');
});

test('REPAIRED R2-2: a handover works in either order, also when the leaving owner is paused or dated with a stated «ohne»', () => {
  for (const leaves of [{ suspended: true, expiresOn: null }, { suspended: false, expiresOn: '2999-01-01' }, { role: 'owner', suspended: true }]) {
    const b = book({ anna: 'viewer' });
    b.must('set_role', { memberId: b.ids.agent, role: 'agent' });
    const [out, comes] = [{ memberId: b.ids.studio, ...leaves }, { memberId: b.ids.anna, role: 'owner' }];
    b.must('set_members', { changes: [out, comes] });
    const c = book({ anna: 'viewer' });
    c.must('set_role', { memberId: c.ids.agent, role: 'agent' });
    c.must('set_members', { changes: [{ ...comes, memberId: c.ids.anna }, { ...out, memberId: c.ids.studio }] });
    const d = book();
    d.must('set_role', { memberId: d.ids.agent, role: 'agent' });
    assert.equal(d.run('set_members', { changes: [{ memberId: d.ids.studio, ...leaves }] }).error, 'last_owner', 'nobody comes: refused as ever');
  }
});

test('REPAIRED R2-3: the trail names no block that was there already', () => {
  const b = book();
  const id = b.role('Eigene', ['read_books']);
  b.must('set_role_area', { roleId: id, rights: { block: ['po_send'] } });
  const r = b.must('set_role_area', { roleId: id, rights: { give: ['post'], block: ['po_send'] } });
  assert.deepEqual(r.blocked, []);
  assert.deepEqual(b.audit(id).slice(-2), ['set_action_rights', 'update']);
  assert.deepEqual([...(b.must('list_actions', { roleId: id }).blocked ?? [])], ['po_send'], 'and it stays');
});

test('HELD L4: a role that manages access and reads nothing there says «kein» beside its tick, as the text of the verb states', () => {
  const b = book();
  const id = b.role('Verwaltung', ['manage_members']);
  const zugriff = b.must('list_roles').roles.find((r) => r.id === id).areas.find((a) => a.area === 'zugriff');
  assert.deepEqual([zugriff.word, zugriff.verwalten], ['kein', 'all']);
  assert.match(String(getAction('list_roles').summary), /kein beside a tick: the role holds that tick alone/);
});
