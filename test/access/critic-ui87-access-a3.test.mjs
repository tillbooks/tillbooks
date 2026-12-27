/**
 * Non-author probes, round 3 of «Zugriff A»: under `access.sod_mode` = refuse only the pairs a change newly joins are refused,
 * and `set_members` writes in the order of who is an owner at the end. HELD: attacked and stood. LOW: a finding of the report,
 * repaired after the round, so its probe asserts the repaired answer. Invented names only.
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

const CAPS = ['read_books', 'post', 'pay', 'review', 'read_sales', 'issue'];
const PAIRS = [['post', 'review'], ['create_vendor_bill', 'approve_vendor_bill'], ['read_books', 'pay'], ['issue', 'project_line_link']];
const RULES = PAIRS.map((p) => p.join('+')).join(', ');
const ACTS = ['create_vendor_bill', 'approve_vendor_bill', 'project_line_link'];
/** The pairs a role holds, by the rules above and the table on disk, never by the engine's own answer. */
const pairsOf = (caps, blocks) => {
  const has = (x) => (ACTS.includes(x) ? !blocks.includes(x) && [CAPABILITY_FOR_ACTION[x]].flat().every((c) => caps.includes(c)) : caps.includes(x));
  return PAIRS.filter(([a, b]) => has(a) && has(b)).map((p) => p.join('+'));
};

test('HELD 600 random writes under refuse: no write brings a role to a pair it did not hold, and none that joins no pair is refused', (t) => {
  for (const a of ACTS) assert.equal(CAPABILITY_FOR_ACTION[a], 'post', a);
  const b = book({ mara: 'viewer' });
  b.set('access.sod_rules', RULES);
  b.set('access.action_rights', 'on');
  b.must('set_agent_dial', { capability: 'customize', level: 'auto', idempotencyKey: key() });
  const ids = ['bookkeeper', 'treuhaender', 'agent'];
  for (let i = 0; i < 9; i++) {
    const id = b.role(`R${i}`, some(CAPS, 55));
    const blocked = some(ACTS, 40);
    if (blocked.length > 0) b.must('set_role_action_rights', { roleId: id, blocked });
    if (i > 6) b.must('archive_role', { roleId: id, idempotencyKey: key() });
    ids.push(id);
  }
  b.set('access.sod_mode', 'refuse');
  const now = (id) => {
    const all = b.must('list_roles').roles.find((r) => r.id === id);
    return { caps: all?.capabilities ?? b.rights(id), blocks: b.blocks(id) };
  };
  const seen = { stored: 0, refused: 0, holders: 0, agent: 0 };
  for (let i = 0; i < 600; i++) {
    if (i % 30 === 0) {
      // Refuse only ever loses pairs: some roles get theirs back while the check is off, as a book that switches it on has them.
      b.set('access.sod_mode', 'off');
      for (const id of some(ids.slice(0, 10), 60)) b.must('set_role_area', { roleId: id, rights: { give: ['post', ...some(CAPS, 80)], unblock: ['approve_vendor_bill', ...some(ACTS, 80)] } });
      b.set('access.sod_mode', 'refuse');
    }
    const id = ids[rnd(ids.length)];
    const was = now(id);
    const had = pairsOf(was.caps, was.blocks);
    const give = some(CAPS, 20);
    const take = some(CAPS.filter((c) => !give.includes(c)), 20);
    const block = some(ACTS, 20);
    const unblock = some(ACTS.filter((a) => !block.includes(a)), 25);
    const calls = [
      ['set_role_area', { roleId: id, rights: { give, take, block, unblock } }, { caps: [...was.caps.filter((c) => !take.includes(c)), ...give], blocks: [...was.blocks.filter((a) => !unblock.includes(a)), ...block] }],
      ['define_role', { roleId: id, capabilities: give, idempotencyKey: key() }, { caps: give, blocks: was.blocks }],
      ['define_role', { roleId: id, name: `N${i}`, idempotencyKey: key() }, was],
      ['copy_role', { fromRoleId: id, name: `K${i}`, idempotencyKey: key() }, null],
    ];
    const [verb, input, want] = calls[rnd(10) < 6 ? 0 : 1 + rnd(3)];
    if (verb === 'set_role_area' && (give.length + take.length + block.length + unblock.length === 0 || ids.indexOf(id) > 9)) continue;
    if (verb === 'copy_role' && ids.indexOf(id) > 9) continue;
    const agent = rnd(4) === 0;
    const r = agent ? b.rest(verb, input) : b.run(verb, input);
    const said = `${verb} ${JSON.stringify(input)} on ${JSON.stringify(was)}: ${JSON.stringify(r)}`;
    if (agent && ['person_only', 'owner_only'].includes(r.error)) { assert.deepEqual(now(id), was); seen.agent += 1; continue; }
    if (want === null) {
      assert.equal(r.ok, had.length === 0, said);
      if (r.ok) assert.deepEqual(pairsOf(b.rights(r.roleId), b.blocks(r.roleId)), []);
      else assert.deepEqual([...r.conflicts].sort(), [...had].sort());
      if (r.ok) b.must('archive_role', { roleId: r.roleId, idempotencyKey: key() });
      continue;
    }
    const joined = pairsOf(want.caps, want.blocks).filter((p) => !had.includes(p));
    const is = now(id);
    if (joined.length > 0) {
      assert.equal(r.error, 'sod_conflict', said);
      assert.deepEqual([...r.conflicts].sort(), [...joined].sort(), said);
      assert.deepEqual([[...is.caps].sort(), is.blocks], [[...was.caps].sort(), was.blocks]);
      seen.refused += 1;
      continue;
    }
    assert.equal(r.ok, true, said);
    assert.deepEqual(pairsOf(is.caps, is.blocks).filter((p) => !had.includes(p)), [], said);
    seen.stored += 1;
    if (had.length > 0) seen.holders += 1;
  }
  t.diagnostic(JSON.stringify(seen));
  assert.ok(seen.stored > 80 && seen.refused > 40 && seen.holders > 40 && seen.agent > 10, JSON.stringify(seen));
});

test('HELD an assignment, an invite and a bulk change count every pair, held before or not; an approved Vorschlag joins none', () => {
  const b = book({ anna: 'viewer' });
  const both = b.role('Beides', ['read_books', 'post', 'review']);
  const clean = b.role('Rein', ['read_books', 'post']);
  b.set('access.sod_mode', 'refuse');
  const all = b.all();
  assert.equal(b.run('set_role', { memberId: b.ids.anna, role: both }).error, 'sod_conflict');
  assert.equal(b.run('set_members', { changes: [{ memberId: b.ids.anna, role: both }] }).error, 'sod_conflict');
  assert.equal(b.run('invite_member', { email: 'neu@muster.example', role: both, idempotencyKey: key() }).error, 'sod_conflict');
  assert.equal(b.run('set_role', { memberId: b.ids.anna, role: 'bookkeeper' }).error, 'sod_conflict', 'a shipped role as it ships');
  assert.equal(b.all(), all);
  b.set('access.action_rights', 'on');
  b.must('set_role_area', { roleId: clean, rights: { block: ['approve_vendor_bill'] } });
  b.must('set_agent_dial', { capability: 'customize', level: 'ask', idempotencyKey: key() });
  const drafted = b.rest('set_role_area', { roleId: clean, rights: { give: ['review'] } });
  assert.equal(drafted.drafted, true);
  assert.equal(b.run('approve_drafted_action', { actionId: drafted.actionId }).error, 'sod_conflict');
  assert.deepEqual(b.rights(clean), ['post', 'read_books']);
});

test('HELD 150 random lists in every order: the same answer, and never without an anchor', (t) => {
  const seen = { ok: 0, last_owner: 0 };
  for (let i = 0; i < 150; i++) {
    const start = ['anna', 'beat', 'cleo'].map((p) => [p, ['owner', 'viewer', 'bookkeeper'][rnd(3)], rnd(3) === 0, [null, null, '2999-01-01', '2020-01-01'][rnd(4)]]);
    const make = () => {
      const b = book({ anna: 'viewer', beat: 'viewer', cleo: 'viewer' });
      for (const [p, role, suspended, expiresOn] of start) b.must('set_members', { changes: [{ memberId: b.ids[p], role, suspended, expiresOn }] });
      b.must('set_role', { memberId: b.ids.agent, role: 'agent' });
      return b;
    };
    const list = ['anna', 'beat', 'cleo'].filter(() => rnd(4) > 0).map((p) => [p, {
      ...(rnd(2) === 0 ? { role: ['owner', 'viewer', 'bookkeeper'][rnd(3)] } : {}),
      ...(rnd(2) === 0 ? { expiresOn: [null, '2999-01-01', '2020-01-01'][rnd(3)] } : {}),
      suspended: rnd(3) === 0,
    }]);
    // The caller, the one sure owner, leaves too: last in the list in the first two orders, first in the third.
    const me = ['studio', [{ role: 'viewer' }, { suspended: true, expiresOn: null }, { suspended: false, expiresOn: '2999-01-01' }][rnd(3)]];
    const answers = [[...list, me], [...[...list].reverse(), me], [me, ...list]].map((order, which) => {
      const b = make();
      const before = b.all();
      const r = b.run('set_members', { changes: order.map(([p, c]) => ({ memberId: b.ids[p], ...c })) });
      const anchors = b.db.prepare("SELECT count(*) AS n FROM workspace_member WHERE role = 'owner' AND suspended_at IS NULL AND expires_on IS NULL").get().n;
      assert.ok(anchors > 0, JSON.stringify([start, order]));
      if (!r.ok) assert.equal(b.all(), before);
      const rows = JSON.parse(before)[2].map((m) => ({ ...m, ...(order.map(([p, c]) => ({ id: b.ids[p], c })).find((x) => x.id === m.id)?.c ?? {}) }));
      const stays = rows.some((m) => m.role === 'owner' && (m.suspended ?? m.suspended_at !== null) === false && (m.expiresOn === undefined ? m.expires_on : m.expiresOn) === null);
      if (which === 2) {
        // Stepping down first can meet another refusal (R3-2), never the last-owner rule where an owner stays.
        if (stays) assert.notEqual(r.error, 'last_owner', JSON.stringify([start, order, r]));
        else assert.notEqual(r.ok, true, JSON.stringify([start, order, r]));
        return '';
      }
      assert.equal(r.ok === true, stays, `${JSON.stringify([start, order])} ${JSON.stringify(r)}`);
      return r.ok ? 'ok' : r.error;
    });
    assert.equal(answers[0], answers[1]);
    seen[answers[0]] = (seen[answers[0]] ?? 0) + 1;
  }
  t.diagnostic(JSON.stringify(seen));
});

test('R3-1, repaired: under refuse the answer names the pairs that have no way back, and only then', () => {
  const b = book();
  b.set('access.action_rights', 'on');
  b.set('access.sod_mode', 'refuse');
  const r = b.must('set_role_area', { roleId: 'treuhaender', rights: { take: ['review'] } });
  const back = b.run('set_role_area', { roleId: 'treuhaender', rights: { give: r.taken, take: r.given } });
  assert.equal(back.error, 'sod_conflict');
  assert.ok(r.noWayBack.length > 0);
  assert.deepEqual([...r.noWayBack].sort(), [...back.conflicts].sort());
  // A narrowing that ends no pair keeps its way back, and with the pairs only warned about every change does.
  const plain = b.must('set_role_area', { roleId: 'treuhaender', rights: { take: ['time.approve'] } });
  assert.equal(plain.noWayBack, undefined);
  assert.equal(b.run('set_role_area', { roleId: 'treuhaender', rights: { give: plain.taken, take: plain.given } }).ok, true);
  b.set('access.sod_mode', 'warn');
  const warned = b.must('set_role_area', { roleId: 'bookkeeper', rights: { take: ['pay'] } });
  assert.equal(warned.noWayBack, undefined);
  assert.equal(b.run('set_role_area', { roleId: 'bookkeeper', rights: { give: warned.taken, take: warned.given } }).ok, true);
});

test('R3-1, the same for people: an earlier role that joins a pair is not handed out again, and the answer says so', () => {
  const b = book({ anna: 'treuhaender', beat: 'viewer' });
  b.set('access.sod_mode', 'refuse');
  const r = b.must('set_members', { changes: [{ memberId: b.ids.anna, role: 'viewer' }] });
  assert.ok(r.noWayBack.length > 0);
  assert.equal(b.run('set_members', { changes: r.before }).error, 'sod_conflict');
  const paused = b.must('set_members', { changes: [{ memberId: b.ids.beat, suspended: true }] });
  assert.equal(paused.noWayBack, undefined);
  assert.equal(b.run('set_members', { changes: paused.before }).ok, true);
});

test('R3-2, repaired: a caller who names their own step down first is still themselves for the rest of the list', () => {
  const at = (order, beatIs, beatGets) => {
    const b = book({ anna: 'viewer', beat: beatIs });
    const by = { me: { memberId: b.ids.studio, role: 'viewer' }, anna: { memberId: b.ids.anna, role: 'owner' }, beat: { memberId: b.ids.beat, ...beatGets } };
    const before = b.all();
    const r = b.run('set_members', { changes: order.map((x) => by[x]) });
    if (!r.ok) assert.equal(b.all(), before);
    const bound = b.db.prepare("SELECT count(*) AS n FROM member_owner_bound WHERE dimension = 'paused'").get().n;
    return [r.ok ? 'ok' : r.error, bound];
  };
  const [last, first] = [['anna', 'beat', 'me'], ['me', 'anna', 'beat']];
  assert.deepEqual(at(last, 'owner', { role: 'bookkeeper' }), ['ok', 0]);
  assert.deepEqual(at(first, 'owner', { role: 'bookkeeper' }), ['ok', 0]);
  assert.deepEqual(at(last, 'bookkeeper', { suspended: true }), ['ok', 1], 'the pause binds as an owner\'s');
  assert.deepEqual(at(first, 'bookkeeper', { suspended: true }), ['ok', 1], 'the same pause binds the same');
});
