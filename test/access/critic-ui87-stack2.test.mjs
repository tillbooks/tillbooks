/**
 * Non-author probes, second reading of the Zugriff stack (US-A24.28, .29, .32, .88 to .90), head 3312992e96. A test named
 * DEFECT asserts what should be and is `todo` while it is red. HELD is what an attack did not break. Invented names only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { runGoverned, runGovernedAsync } from '../../dist/api/agent-gate.js';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { CAPABILITY_IDS } from '../../dist/core/access/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { groupFile, makeGroup } from '../konzern/fixture.mjs';
import { must, rolesWorld } from '../instance/support.mjs';

let n = 0;
const ok = (r, why = '') => {
  assert.equal(r.ok, true, `${why} ${JSON.stringify(r)}`);
  return r;
};
/** A small seeded generator: the same steps on every run. */
const seeded = (seed) => {
  let s = seed >>> 0;
  const next = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const pick = (list) => list[Math.floor(next() * list.length)];
  return { next, pick, some: (list, p) => list.filter(() => next() < p) };
};
function book(roles = {}, people = {}) {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const run = (name, input = {}, who = deps) => runGoverned(who, getAction(name), { workspaceId, ...input });
  const as = (name) => {
    const id = resolveServedActor(deps.store, `${name}@muster.example`);
    return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  };
  const role = {};
  const ids = {};
  for (const [name, capabilities] of Object.entries(roles)) role[name] = ok(run('define_role', { name, capabilities, idempotencyKey: `r-${++n}` })).roleId;
  for (const [name, r] of Object.entries(people)) {
    const inv = ok(run('invite_member', { email: `${name}@muster.example`, role: role[r] ?? r, idempotencyKey: `i-${++n}` }));
    ok(getAction('accept_invite').run(as(name), { token: inv.token }));
    ids[name] = inv.memberId;
  }
  const set = (key, value) => ok(run('settings_set', { key, value, idempotencyKey: `s-${++n}` }));
  const rolesNow = () => new Map(ok(run('list_roles')).roles.map((r) => [r.id, r]));
  const members = () => ok(run('list_members')).members;
  const blocksOf = (roleId) => ok(run('list_actions', { roleId, query: 'send_invoice' })).blocked;
  return { deps, workspaceId, run, as, role, ids, set, rolesNow, members, blocksOf };
}
const sorted = (x) => [...x].sort();

// ---- The eye: the read that slips through ---------------------------------------------------------------------------

const PERIOD = { periodStart: '2026-01-01', periodEnd: '2026-12-31' };

test('REPAIRED S-1a: a group read with a workspaceId that names no company runs in the caller\'s own name', () => {
  const { deps, companies } = groupFile(2);
  const groupId = makeGroup(deps, companies);
  for (const workspaceId of ['gibt-es-nicht', null, '']) {
    const r = runGoverned(deps, getAction('group_report'), { groupId, ...PERIOD, workspaceId, asRole: 'viewer' });
    assert.equal(r.error, 'preview_one_company', `${JSON.stringify(workspaceId)} ${JSON.stringify(r).slice(0, 90)}`);
  }
});

test('REPAIRED S-1b: a read of this computer with the company named beside it answers with the person\'s instance rights', () => {
  const { host, ws, anna, ivo } = rolesWorld();
  must(host, 'settings_set', { workspaceId: ws, key: 'access.preview_as_role', value: 'on', idempotencyKey: `on-${++n}` });
  const input = { workspaceId: ws };
  assert.equal(runGoverned(ivo, getAction('instance_role_list'), input).error, 'permission_denied', 'a real viewer is refused');
  const seen = runGoverned(anna, getAction('instance_role_list'), { ...input, asRole: 'viewer' });
  assert.notEqual(seen.ok, true, 'the view of the viewer lists the instance roles');
});

test('HELD: the Studio always names the company of the view, and then every one of these is refused, on both doors', async () => {
  const { deps, companies } = groupFile(2);
  const groupId = makeGroup(deps, companies);
  for (const id of companies) ok(runGoverned(deps, getAction('settings_set'), { workspaceId: id, key: 'access.preview_as_role', value: 'on', idempotencyKey: `on-${id}` }));
  for (const more of [{}, { workspaceId: 'gibt-es-nicht' }, { workspaceId: companies[1] }]) {
    const input = { groupId, ...PERIOD, ...more, asRole: 'viewer', asRoleIn: companies[0] };
    assert.equal(runGoverned(deps, getAction('group_report'), input).error, 'preview_one_company');
    assert.equal((await runGovernedAsync(deps, getAction('group_report'), input)).error, 'preview_one_company');
  }
});

test('HELD: a manager who holds half looks at a role that holds more: every read answers as the rights of both together, and never where the manager gets nothing', () => {
  const half = [...CAPABILITY_IDS.filter((_, i) => i % 2 === 0), 'manage_members', 'read_members'];
  const other = CAPABILITY_IDS.filter((_, i) => i % 3 === 0);
  const b = book({ Halb: half, Drittel: other, Beide: other.filter((c) => half.includes(c)) }, { mara: 'Halb', beide: 'Beide', voll: 'owner' });
  b.set('access.preview_as_role', 'on');
  b.set('access.action_rights', 'on');
  ok(b.run('set_role_action_rights', { roleId: b.role.Halb, blocked: ['list_members'] }));
  const mara = b.as('mara');
  const NAMES = new Set(['whoami', 'workspace_brief', 'preview_feedback']);
  const writes = () => b.deps.store.db.prepare('SELECT total_changes() AS n').get().n;
  let seen = 0;
  for (const a of ACTIONS) {
    if (a.kind !== 'read' || a.inputSchema?.properties?.workspaceId === undefined || NAMES.has(a.name)) continue;
    const own = b.run(a.name, {}, mara);
    const before = writes();
    const all = b.run(a.name, { asRole: 'owner' }, mara);
    const part = b.run(a.name, { asRole: b.role.Drittel }, mara);
    assert.equal(writes(), before, `${a.name} writes`);
    assert.deepEqual([all.ok, all.error, all.capability], [own.ok, own.error, own.capability], `${a.name} as owner`);
    if (part.ok) assert.equal(own.ok, true, a.name);
    if (a.name !== 'list_members') {
      const real = b.run(a.name, {}, b.as('beide'));
      assert.deepEqual([part.ok, part.error, part.capability], [real.ok, real.error, real.capability], `${a.name} as both`);
    }
    seen += 1;
  }
  assert.ok(seen > 500, String(seen));
  assert.equal(b.run('list_members', { asRole: 'owner' }, mara).actionBlocked, true, 'the manager\'s own block stays');
});

// ---- One word per area ------------------------------------------------------------------------------------------------

test('HELD: every pair of words of every area, on four roles: stored is exactly the difference, and the answer says it', () => {
  const b = book({ Probe: ['tasks.read'] });
  const table = ok(b.run('list_roles')).areas;
  const rnd = seeded(7);
  const LADDER = ['lesen', 'bearbeiten', 'freigeben'];
  const stored = () => new Set(b.rolesNow().get(b.role.Probe).capabilities);
  /** The oracle, from the rule's text: the word's steps and the borrowed reading in, the area's higher steps out, «kein» takes the ticks. */
  const after = (entry, word, held) => {
    const next = new Set(held);
    const upTo = LADDER.indexOf(word);
    for (const { id, step } of entry.rights) {
      const at = LADDER.indexOf(step);
      if (at < 0) { if (word === 'kein') next.delete(id); } else if (at <= upTo) next.add(id); else next.delete(id);
    }
    if (word !== 'kein' && entry.readWith !== undefined) next.add(entry.readWith);
    return next;
  };
  const move = (to) => {
    const now = stored();
    const give = [...to].filter((c) => !now.has(c));
    const take = [...now].filter((c) => !to.has(c));
    if (give.length + take.length > 0) ok(b.run('set_role_area', { roleId: b.role.Probe, rights: { give, take } }));
  };
  let pairs = 0;
  for (const base of [[], CAPABILITY_IDS, rnd.some(CAPABILITY_IDS, 0.5), rnd.some(CAPABILITY_IDS, 0.2)]) {
    for (const entry of table) {
      for (const from of entry.words) {
        for (const to of entry.words) {
          move(after(entry, from, new Set(base)));
          const held = stored();
          const want = after(entry, to, held);
          const r = b.run('set_role_area', { roleId: b.role.Probe, area: entry.id, word: to });
          if (to === 'kein' && entry.readWith !== undefined && held.has(entry.readWith)) {
            assert.equal(r.error, 'area_read_elsewhere', `${entry.id} ${from} ${to}`);
            assert.deepEqual(sorted(stored()), sorted(held));
            continue;
          }
          ok(r, `${entry.id} ${from} ${to}`);
          assert.deepEqual(sorted(stored()), sorted(want), `${entry.id} ${from} ${to}`);
          assert.deepEqual([sorted(r.given), sorted(r.taken)], [sorted([...want].filter((c) => !held.has(c))), sorted([...held].filter((c) => !want.has(c)))]);
          pairs += 1;
        }
      }
    }
  }
  assert.ok(pairs > 600, String(pairs));
});

// ---- Nobody gains a right, over any verb and in any order ---------------------------------------------------------------

test('HELD: 300 random acts of a manager under the ceiling, over six verbs: nobody gains what the manager does not hold, the manager gains nothing, an owner stays', () => {
  const tally = {};
  for (const seed of [1, 2, 3]) {
    const rnd = seeded(seed);
    const some = (p) => rnd.some(CAPABILITY_IDS, p);
    const b = book({ Leitung: [...some(0.4), 'manage_members', 'read_members'], A: some(0.4), B: some(0.2), C: some(0.7) }, { mara: 'Leitung', anna: 'A', beat: 'B', carl: 'C', dora: 'viewer' });
    b.set('access.action_rights', 'on');
    ok(b.run('set_role_action_rights', { roleId: b.role.Leitung, blocked: ['send_invoice'] }));
    ok(b.run('set_role_action_rights', { roleId: b.role.C, blocked: ['send_invoice', 'po_send'] }));
    b.set('access.grant_ceiling', 'own_rights');
    b.set('access.sod_mode', rnd.pick(['off', 'refuse']));
    const mara = b.as('mara');
    const state = () => {
      const roles = b.rolesNow();
      const blocks = new Map();
      for (const { role } of b.members()) if (!blocks.has(role)) blocks.set(role, role === 'owner' ? [] : b.blocksOf(role));
      return new Map(b.members().map((m) => [m.memberId, { role: m.role, status: m.status, caps: new Set(roles.get(m.role)?.capabilities ?? []), blocks: new Set(blocks.get(m.role)) }]));
    };
    const needs = new Map(['send_invoice', 'po_send'].map((x) => [x, ok(b.run('list_actions', { query: x })).actions.find((a) => a.id === x).capabilities]));
    /** A block counts where the role holds the rights of the activity: freeing it anywhere else hands out nothing. */
    const can = (m) => [...needs].filter(([x, caps]) => caps.every((c) => m.caps.has(c)) && !m.blocks.has(x)).map(([x]) => x);
    const top = state().get(b.ids.mara);
    for (let i = 0; i < 100; i += 1) {
      const before = state();
      const roleIds = [...b.rolesNow().values()].filter((r) => !r.archived).map((r) => r.id);
      const person = () => rnd.pick(Object.values(b.ids));
      const rights = () => {
        // Half of them stay within what the manager holds, or nearly every step would be past the ceiling.
        const inside = rnd.next() < 0.5;
        const give = some(0.05).filter((c) => !inside || top.caps.has(c));
        return { give, take: (inside ? CAPABILITY_IDS.filter((c) => !top.caps.has(c)) : some(0.05)).filter((c) => !give.includes(c)) };
      };
      const act = rnd.pick([
        () => ['set_role', { memberId: person(), role: rnd.pick(roleIds) }],
        () => ['set_role_area', { roleId: rnd.pick(roleIds), rights: { ...rights(), ...(rnd.next() < 0.5 ? { unblock: ['send_invoice'] } : { block: ['po_send'] }) } }],
        () => ['set_role_area', { roleId: rnd.pick(roleIds), area: rnd.pick(['verkauf', 'buchhaltung', 'zugriff', 'zahlungen', 'personal']), word: rnd.pick(['kein', 'lesen', 'freigeben']) }],
        () => ['copy_role', { fromRoleId: rnd.pick(roleIds), name: `K${++n}`, rights: rights(), memberId: person(), idempotencyKey: `c-${++n}` }],
        () => ['copy_role', { template: rnd.pick(['revision', 'lohnstelle', 'kasse', 'leer']), name: `K${++n}`, rights: rights(), memberId: person(), idempotencyKey: `c-${++n}` }],
        () => ['set_members', { changes: rnd.some(Object.values(b.ids), 0.5).map((memberId) => ({ memberId, ...rnd.pick([{ role: rnd.pick(roleIds) }, { suspended: rnd.next() < 0.5 }, { expiresOn: rnd.pick([null, '2026-12-31', '2026-07-01']) }]) })) }],
        () => ['define_role', { roleId: rnd.pick(roleIds), capabilities: some(0.3).filter((c) => top.caps.has(c) || rnd.next() < 0.02), idempotencyKey: `d-${++n}` }],
        () => ['set_role_action_rights', { roleId: rnd.pick(roleIds), blocked: rnd.some(['send_invoice', 'po_send'], 0.5) }],
      ])();
      const r = b.run(act[0], act[1], mara);
      const after = state();
      const key = `${act[0]} ${r.ok ? 'ok' : r.error}`;
      tally[key] = (tally[key] ?? 0) + 1;
      if (!r.ok) assert.deepEqual(after, before, `${act[0]} refused and something moved`);
      for (const [id, now] of after) {
        const was = before.get(id);
        const gained = [...now.caps].filter((c) => !was.caps.has(c));
        const freed = can(now).filter((x) => !can(was).includes(x));
        const why = `${JSON.stringify(act)} gives ${id}: ${gained} ${freed}`;
        if (now.role === 'owner') assert.equal(was.role, 'owner', why);
        assert.ok(gained.every((c) => top.caps.has(c)), why);
        assert.ok(freed.every((x) => can(top).includes(x)), why);
      }
      const me = after.get(b.ids.mara);
      assert.ok([...me.caps].every((c) => top.caps.has(c)) && can(me).every((x) => can(top).includes(x)), JSON.stringify(act));
      assert.ok([...after.values()].some((m) => m.role === 'owner' && m.status === 'active'));
      // Mara may only have lost: set her back, so the next step is one of a manager again.
      if (me.role !== top.role || me.status !== 'active') ok(b.run('set_members', { changes: [{ memberId: b.ids.mara, role: top.role, suspended: false, expiresOn: null }] }));
      const lost = [...top.caps].filter((c) => !b.rolesNow().get(top.role).capabilities.includes(c));
      if (lost.length > 0) ok(b.run('define_role', { roleId: top.role, capabilities: [...top.caps], idempotencyKey: `t-${++n}` }));
    }
  }
  assert.ok(Object.entries(tally).filter(([k]) => k.endsWith(' ok')).length >= 6, JSON.stringify(tally));
  if (process.env.CRITIC_TALLY) console.log(tally);
});

test('HELD: a list of several people ends the same in every order, the caller among them, and an owner stays', () => {
  const rnd = seeded(11);
  const kinds = [{ role: 'owner' }, { role: 'viewer' }, { role: 'bookkeeper' }, { suspended: true }, { suspended: false }, { expiresOn: null }, { expiresOn: '2026-12-31' }];
  const outcomes = { ok: 0, refused: 0 };
  for (let i = 0; i < 60; i += 1) {
    const start = { mara: 'owner', anna: rnd.pick(['owner', 'viewer']), beat: rnd.pick(['bookkeeper', 'viewer']) };
    const plan = rnd.some(Object.keys(start), 0.8).map((who) => [who, Object.assign({}, rnd.pick(kinds), rnd.pick(kinds))]);
    if (plan.length === 0) continue;
    const orders = plan.length === 1 ? [plan] : [plan, [...plan].reverse(), [...plan.slice(1), plan[0]]];
    const ends = orders.map((order) => {
      const b = book({}, start);
      const r = b.run('set_members', { changes: order.map(([who, c]) => ({ memberId: b.ids[who], ...c })) }, b.as('mara'));
      const end = b.members().filter((m) => m.memberId !== undefined).map((m) => [m.email, m.role, m.status, m.expiresOn ?? null]).sort();
      assert.ok(b.members().some((m) => m.role === 'owner' && m.status === 'active'));
      return JSON.stringify([r.ok, r.ok ? end : 'refused']);
    });
    assert.equal(new Set(ends).size, 1, `${JSON.stringify([start, plan])} ${ends.join('\n')}`);
    outcomes[ends[0].startsWith('[true') ? 'ok' : 'refused'] += 1;
  }
  assert.ok(outcomes.ok > 15, JSON.stringify(outcomes));
});

// ---- The way back -------------------------------------------------------------------------------------------------------

test('HELD: under `refuse`, `noWayBack` stands in an answer exactly when the way back is refused `sod_conflict`', () => {
  const rnd = seeded(5);
  const tally = { said: 0, free: 0 };
  const b = book(
    { Alles: ['read_books', 'post', 'review', 'pay', 'read_sales'], Buch: ['read_books', 'post'], Zahl: ['read_books', 'pay', 'post'], Sicht: ['read_books', 'review'] },
    { anna: 'Alles', beat: 'Buch', carl: 'Zahl' },
  );
  b.set('access.sod_rules', 'post+review, pay+post');
  const roleIds = Object.values(b.role);
  for (let i = 0; i < 160; i += 1) {
    b.set('access.sod_mode', 'off');
    for (const [name, r] of [['anna', 'Alles'], ['beat', 'Buch'], ['carl', 'Zahl']]) ok(b.run('set_role', { memberId: b.ids[name], role: b.role[r] }));
    for (const [r, caps] of [['Alles', ['read_books', 'post', 'review', 'pay', 'read_sales']], ['Zahl', ['read_books', 'pay', 'post']]]) ok(b.run('define_role', { roleId: b.role[r], capabilities: caps, idempotencyKey: `b-${++n}` }));
    b.set('access.sod_mode', 'refuse');
    const who = rnd.pick(['anna', 'beat', 'carl']);
    const [forth, back] = rnd.pick([
      () => {
        const earlier = b.members().find((m) => m.memberId === b.ids[who]).role;
        return [['set_role', { memberId: b.ids[who], role: rnd.pick(roleIds) }], () => ['set_role', { memberId: b.ids[who], role: earlier }]];
      },
      () => [['set_members', { changes: ['anna', 'beat', 'carl'].map((p) => ({ memberId: b.ids[p], role: rnd.pick([b.role.Buch, b.role.Sicht, 'viewer']) })) }], (r) => ['set_members', { changes: r.before }]],
      () => [['set_role_area', { roleId: rnd.pick(roleIds), rights: { take: rnd.some(['post', 'review', 'pay'], 0.4).concat('read_sales') } }], (r) => ['set_role_area', { roleId: r.roleId, rights: { give: r.taken, take: r.given } }]],
      () => [['copy_role', { fromRoleId: rnd.pick(roleIds), name: `N${++n}`, rights: { take: [rnd.pick(['post', 'review'])] }, memberId: b.ids[who], idempotencyKey: `n-${++n}` }], (r) => ['set_role', r.before]],
    ])();
    const r = b.run(...forth);
    if (!r.ok || r.changed === false || r.changed === 0) continue;
    const reverse = back(r);
    const undone = b.run(...reverse);
    assert.equal(undone.error === 'sod_conflict', r.noWayBack !== undefined, `${JSON.stringify(forth)} ${JSON.stringify(r)} ${JSON.stringify(undone)}`);
    tally[r.noWayBack === undefined ? 'free' : 'said'] += 1;
  }
  assert.ok(tally.said > 20 && tally.free > 20, JSON.stringify(tally));
});

// ---- A plan that has grown old --------------------------------------------------------------------------------------------

test('REPAIRED S-2: «a new role for this person», applied after somebody took the person out of the role, hands the old role\'s rights back', () => {
  const b = book({ Zahlen: ['read_books', 'read_sales', 'pay'] }, { anna: 'Zahlen' });
  const p = ok(b.run('plan_access_need', { memberId: b.ids.anna, mayNot: ['read_books'] })).proposals.find((x) => x.kind === 'new_role');
  assert.deepEqual(p.give, []);
  ok(b.run('set_role', { memberId: b.ids.anna, role: 'viewer' }));
  const r = b.run(p.action, { ...p.input, name: 'Neu', idempotencyKey: 'neu' });
  const now = b.rolesNow().get(b.members().find((m) => m.memberId === b.ids.anna).role).capabilities;
  assert.ok(!r.ok || !now.includes('pay'), 'Anna pays again; the plan said it gives nothing');
});
