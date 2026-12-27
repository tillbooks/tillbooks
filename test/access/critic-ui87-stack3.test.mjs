/**
 * Non-author probes, third reading of the Zugriff stack (US-A24.28, .29, .32, .61, .88 to .90), head 8383b39821. A test named
 * DEFECT asserts what should be and was red on 8383b39821. HELD is what an attack did not break. Invented names only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { runGoverned, runGovernedAsync } from '../../dist/api/agent-gate.js';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { CAPABILITY_IDS } from '../../dist/core/access/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let n = 0;
const ok = (r, why = '') => {
  assert.equal(r.ok, true, `${why} ${JSON.stringify(r)}`);
  return r;
};
const seeded = (seed) => {
  let s = seed >>> 0;
  const next = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  return { next, pick: (list) => list[Math.floor(next() * list.length)], some: (list, p) => list.filter(() => next() < p) };
};
const sorted = (x) => [...x].sort();

function book({ people = true } = {}) {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const run = (name, input = {}, who = deps) => runGoverned(who, getAction(name), { workspaceId, ...input });
  const as = (name) => {
    const id = resolveServedActor(deps.store, `${name}@muster.example`);
    return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  };
  const role = (name, capabilities) => ok(run('define_role', { name, capabilities, idempotencyKey: `r-${++n}` })).roleId;
  const join = (name, roleId) => {
    const inv = ok(run('invite_member', { email: `${name}@muster.example`, role: roleId, idempotencyKey: `i-${++n}` }));
    ok(getAction('accept_invite').run(as(name), { token: inv.token }));
    return inv.memberId;
  };
  const set = (key, value) => ok(run('settings_set', { key, value, idempotencyKey: `s-${++n}` }));
  const get = (roleId) => ok(run('list_roles')).roles.find((r) => r.id === roleId);
  const blocks = (roleId) => sorted(ok(run('list_actions', { roleId })).blocked);
  const roleOf = (memberId) => ok(run('list_members')).members.find((m) => m.memberId === memberId).role;
  if (people) join('zoe', 'viewer');
  return { deps, workspaceId, run, as, role, join, set, get, blocks, roleOf, agent: { ...deps, actor: 'agent' } };
}

// ---- S-1: the read that slipped through -----------------------------------------------------------------------------------

test('HELD S-1: every read that is not declared for one company is refused in a view, whatever company is named beside it, on both doors', async () => {
  const b = book();
  b.set('access.preview_as_role', 'on');
  const SHIPPED = new Set(['list_workspaces', 'get_api_catalog', 'list_concepts', 'get_concept', 'migration_list_source_adapters', 'migration_list_locale_packs', 'migration_list_extraction_guides', 'migration_get_extraction_guide']);
  let refused = 0;
  for (const a of ACTIONS) {
    if (a.kind !== 'read' || a.inputSchema?.properties?.workspaceId !== undefined || SHIPPED.has(a.name)) continue;
    for (const named of [{}, { workspaceId: b.workspaceId }, { workspaceId: null }, { workspaceId: '' }, { workspaceId: 'gibt-es-nicht' }, { workspaceId: 7 }]) {
      for (const beside of [{}, { asRoleIn: b.workspaceId }]) {
        const input = { groupId: 'g', ...named, ...beside, asRole: 'viewer' };
        assert.equal(runGoverned(b.deps, a, input).error, 'preview_one_company', `${a.name} ${JSON.stringify(input)}`);
        assert.equal((await runGovernedAsync(b.deps, a, input)).error, 'preview_one_company', a.name);
        refused += 1;
      }
    }
  }
  assert.ok(refused > 100, String(refused));
});

test('HELD S-1: no read declared for one company names the caller\'s second company in a view', () => {
  const b = book();
  const second = ok(runGoverned(b.deps, getAction('create_workspace'), { name: 'Zweitfirma Quux AG', idempotencyKey: `w-${++n}` }));
  const other = second.workspaceId ?? second.id;
  assert.equal(typeof other, 'string');
  b.set('access.preview_as_role', 'on');
  const told = [];
  let seen = 0;
  for (const a of ACTIONS) {
    if (a.kind !== 'read' || a.inputSchema?.properties?.workspaceId === undefined) continue;
    const r = b.run(a.name, { asRole: 'viewer', asRoleIn: b.workspaceId });
    const text = JSON.stringify(r);
    if (text.includes(other) || text.includes('Quux')) told.push(a.name);
    seen += 1;
    if (r.ok) assert.equal(b.run(a.name, { asRole: 'viewer', asRoleIn: other }).error, 'preview_one_company', a.name);
  }
  assert.ok(seen > 500, String(seen));
  assert.deepEqual(told, []);
});

// ---- S-2: a plan that has grown old ------------------------------------------------------------------------------------------

test('HELD S-2: both calls of an old plan are refused and leave nothing behind; a value that is no role id is refused; the same key answers the first act', () => {
  const b = book();
  const zahlen = b.role('Zahlen', ['read_books', 'read_sales', 'pay']);
  b.role('Lesen', ['read_books', 'read_sales']);
  const anna = b.join('anna', zahlen);
  const plan = ok(b.run('plan_access_need', { memberId: anna, mayNot: ['pay'] })).proposals;
  const calls = plan.filter((p) => p.kind !== 'change');
  assert.deepEqual(sorted(calls.map((p) => p.action)), ['copy_role', 'set_role']);
  ok(b.run('set_role', { memberId: anna, role: 'viewer' }));
  const state = () => JSON.stringify([b.run('list_roles').roles, b.run('list_members').members, b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get()]);
  const before = state();
  for (const p of calls) {
    const input = p.action === 'copy_role' ? { ...p.input, name: 'Neu', idempotencyKey: 'neu' } : p.input;
    const r = b.run(p.action, input);
    assert.deepEqual([r.error, r.memberId, r.expectedRole, r.role], ['member_role_moved', anna, zahlen, 'viewer'], p.action);
    assert.equal(state(), before, p.action);
    for (const expectedRole of [null, 5, '', 'gibt-es-nicht', ['viewer']]) assert.equal(b.run(p.action, { ...input, expectedRole }).ok, false, `${p.action} ${JSON.stringify(expectedRole)}`);
    assert.equal(state(), before, p.action);
  }
  // A refusal is not kept under the key: with the person back in the role the same call goes through, once.
  ok(b.run('set_role', { memberId: anna, role: zahlen }));
  const copy = calls.find((p) => p.action === 'copy_role').input;
  const first = ok(b.run('copy_role', { ...copy, name: 'Neu', idempotencyKey: 'neu' }));
  assert.deepEqual(b.run('copy_role', { ...copy, name: 'Neu', idempotencyKey: 'neu' }), first);
  assert.equal(b.roleOf(anna), first.roleId);
  assert.ok(!b.get(first.roleId).capabilities.includes('pay'));
});

test('HELD S-2: an agent\'s Vorschlag of an old plan is refused at the approval, and nobody moves', () => {
  const b = book();
  const zahlen = b.role('Zahlen', ['read_books', 'read_sales', 'pay']);
  b.role('Lesen', ['read_books', 'read_sales']);
  const anna = b.join('anna', zahlen);
  const p = ok(b.run('plan_access_need', { memberId: anna, mayNot: ['pay'] }, b.agent)).proposals.find((x) => x.action === 'set_role');
  assert.equal(p.input.expectedRole, zahlen);
  ok(b.run('set_agent_dial', { capability: 'customize', level: 'ask', idempotencyKey: `d-${++n}` }));
  const drafted = b.run('set_role', { ...p.input, idempotencyKey: `x-${++n}` }, b.agent);
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  ok(b.run('set_role', { memberId: anna, role: 'viewer' }));
  const r = b.run('approve_drafted_action', { actionId: drafted.actionId });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.match(JSON.stringify(r), /member_role_moved|vorschlag_stale/);
  assert.equal(b.roleOf(anna), 'viewer');
});

test('OBSERVED: the same `set_role` with `expectedRole` sent twice: done, then «moved»', () => {
  const b = book();
  const anna = b.join('anna', 'viewer');
  const call = { memberId: anna, role: 'bookkeeper', expectedRole: 'viewer' };
  ok(b.run('set_role', call));
  const again = b.run('set_role', call);
  assert.deepEqual([again.error, again.role], ['member_role_moved', 'bookkeeper'], 'without `expectedRole` the same again is ok');
  assert.equal(b.roleOf(anna), 'bookkeeper');
});

// ---- U-1 and the pairs at `set_role_action_rights` ------------------------------------------------------------------------------

const ACTS = ['approve_vendor_bill', 'create_vendor_bill', 'send_invoice', 'po_send', 'post_entry'];

function pairsBook(people) {
  const b = book({ people });
  b.set('access.action_rights', 'on');
  const needs = new Map(ACTS.map((x) => [x, ok(b.run('list_actions', { query: x })).actions.find((a) => a.id === x).capabilities]));
  const holds = (caps, blocked, item) => (needs.has(item) ? !blocked.has(item) && needs.get(item).every((c) => caps.has(c)) : caps.has(item));
  /** The oracle, from the text of US-A24.54. */
  const joined = (pairs, caps, blocked) => pairs.filter(([x, y]) => holds(caps, blocked, x) && holds(caps, blocked, y)).map((p) => p.join('+'));
  return { ...b, needs, joined };
}

test('HELD U-1: 360 random lists of blocked activities, two doors, three modes, with people and without: refused exactly for a pair newly joined, else stored as sent', () => {
  const tally = {};
  for (const people of [true, false]) {
    const b = pairsBook(people);
    const rnd = seeded(people ? 21 : 22);
    const relevant = [...new Set([...b.needs.values()].flat())];
    const roleId = b.role('Probe', ['read_books']);
    for (let i = 0; i < 180; i += 1) {
      const pairs = [[rnd.pick(ACTS), rnd.pick(['review', 'pay', ...relevant])], [rnd.pick(ACTS), rnd.pick(ACTS)]].filter(([x, y]) => x !== y);
      const mode = rnd.pick(['refuse', 'refuse', 'warn', 'off']);
      const caps = new Set(['read_books', ...rnd.some(relevant, 0.85), ...rnd.some(['review', 'pay'], 0.7)]);
      const was = new Set(rnd.some(ACTS, 0.5));
      const to = new Set(rnd.some(ACTS, 0.4));
      const reset = () => {
        b.set('access.sod_mode', 'off');
        ok(b.run('define_role', { roleId, capabilities: [...caps], idempotencyKey: `b-${++n}` }));
        ok(b.run('set_role_action_rights', { roleId, blocked: [...was] }));
        b.set('access.sod_rules', pairs.map((p) => p.join('+')).join(', '));
        b.set('access.sod_mode', mode);
      };
      const before = b.joined(pairs, caps, was);
      const fresh = b.joined(pairs, caps, to).filter((p) => !before.includes(p));
      const refuse = people && mode === 'refuse' && fresh.length > 0;
      const block = [...to].filter((x) => !was.has(x));
      const unblock = [...was].filter((x) => !to.has(x));
      for (const door of ['set_role_action_rights', 'set_role_area']) {
        if (door === 'set_role_area' && block.length + unblock.length === 0) continue;
        reset();
        const r = b.run(door, door === 'set_role_area' ? { roleId, rights: { block, unblock } } : { roleId, blocked: [...to] });
        const why = `${door} ${mode} ${people} ${JSON.stringify({ pairs, was: [...was], to: [...to], r })}`;
        if (refuse) {
          assert.equal(r.error, 'sod_conflict', why);
          assert.deepEqual(sorted(r.conflicts), sorted(new Set(fresh)), why);
          assert.deepEqual(b.blocks(roleId), sorted(was), why);
        } else {
          ok(r, why);
          assert.deepEqual(b.blocks(roleId), sorted(to), why);
        }
        const key = `${door} ${people ? 'people' : 'alone'} ${mode} ${r.ok ? 'ok' : r.error}${before.length > 0 ? ' held' : ''}`;
        tally[key] = (tally[key] ?? 0) + 1;
        if (!r.ok || block.length + unblock.length === 0) continue;
        const undone = b.run(door, door === 'set_role_area' ? { roleId, rights: { block: unblock, unblock: block } } : { roleId, blocked: [...was] });
        if (door === 'set_role_area') assert.equal(undone.error === 'sod_conflict', r.noWayBack !== undefined, `${why} ${JSON.stringify(undone)}`);
        else if (!undone.ok) tally[`${door}: way back refused, answer ${r.noWayBack === undefined ? 'silent' : 'says so'}`] = (tally[`${door}: way back refused, answer ${r.noWayBack === undefined ? 'silent' : 'says so'}`] ?? 0) + 1;
      }
    }
  }
  if (process.env.CRITIC_TALLY) console.log(tally);
  assert.ok(tally['set_role_action_rights people refuse sod_conflict'] > 5, JSON.stringify(tally));
  assert.ok(tally['set_role_action_rights people refuse ok held'] > 5, JSON.stringify(tally));
});

const PAIR = 'approve_vendor_bill+review';
function reviewer(b) {
  const roleId = b.role('Prüfung', [...new Set([...b.needs.get('approve_vendor_bill'), 'review'])]);
  b.set('access.sod_rules', PAIR);
  b.set('access.sod_mode', 'refuse');
  return roleId;
}

test('REPAIRED V-1: `set_role_action_rights` that ends a pair says that its way back is refused', () => {
  const b = pairsBook(true);
  const roleId = reviewer(b);
  const r = ok(b.run('set_role_action_rights', { roleId, blocked: ['approve_vendor_bill'] }));
  assert.equal(b.run('set_role_action_rights', { roleId, blocked: [] }).error, 'sod_conflict', 'the way back');
  assert.deepEqual(r.noWayBack, [PAIR]);
});

test('HELD: an agent blocks one more under `as_today`, frees nothing itself, and its Vorschlag that joins a pair is refused at the approval', () => {
  const b = pairsBook(true);
  const roleId = reviewer(b);
  ok(b.run('set_agent_dial', { capability: 'customize', level: 'auto', idempotencyKey: `d-${++n}` }));
  const ask = (blocked) => b.run('explain_permission', { verb: 'set_role_action_rights', input: { roleId, blocked } }, b.agent);
  assert.equal(ask(['approve_vendor_bill']).verdict, 'execute');
  ok(b.run('set_role_action_rights', { roleId, blocked: ['approve_vendor_bill'] }, b.agent));
  assert.deepEqual(b.blocks(roleId), ['approve_vendor_bill']);
  assert.equal(ask([]).verdict, 'refuse');
  assert.equal(b.run('set_role_action_rights', { roleId, blocked: [] }, b.agent).ok, false);
  ok(b.run('set_agent_dial', { capability: 'customize', level: 'ask', idempotencyKey: `d-${++n}` }));
  for (const [verb, input] of [['set_role_action_rights', { roleId, blocked: [] }], ['set_role_area', { roleId, rights: { unblock: ['approve_vendor_bill'] } }]]) {
    const drafted = b.run(verb, input, b.agent);
    assert.equal(drafted.drafted, true, `${verb} ${JSON.stringify(drafted)}`);
    const r = b.run('approve_drafted_action', { actionId: drafted.actionId });
    assert.equal(r.error, 'sod_conflict', `${verb} ${JSON.stringify(r)}`);
    assert.deepEqual(b.blocks(roleId), ['approve_vendor_bill']);
  }
  const more = b.run('set_role_action_rights', { roleId, blocked: ['approve_vendor_bill', 'send_invoice'] }, b.agent);
  ok(b.run('approve_drafted_action', { actionId: more.actionId }));
  assert.deepEqual(b.blocks(roleId), ['approve_vendor_bill', 'send_invoice']);
});

test('HELD: a role that already holds the pair is still blocked, freed of another block, renamed and narrowed by either door; `warn` names the pair', () => {
  const b = pairsBook(true);
  const roleId = b.role('Prüfung', [...new Set([...b.needs.get('approve_vendor_bill'), 'review', 'send'])]);
  ok(b.run('set_role_action_rights', { roleId, blocked: ['send_invoice'] }));
  b.set('access.sod_rules', PAIR);
  for (const mode of ['refuse', 'warn', 'off']) {
    b.set('access.sod_mode', mode);
    const one = ok(b.run('set_role_action_rights', { roleId, blocked: ['send_invoice', 'po_send'] }), mode);
    if (mode === 'warn') assert.deepEqual(one.conflicts, [PAIR]);
    if (mode === 'off') assert.equal(one.conflicts, undefined);
    ok(b.run('set_role_action_rights', { roleId, blocked: [] }), mode);
    ok(b.run('define_role', { roleId, name: `Prüfung ${mode}`, idempotencyKey: `q-${++n}` }), mode);
    ok(b.run('set_role_area', { roleId, rights: { take: ['send'] } }), mode);
    ok(b.run('set_role_area', { roleId, rights: { give: ['send'], block: ['send_invoice'] } }), mode);
  }
});

test('OBSERVED: with `access.action_rights` off a stored block does nothing, and freeing it is still asked for the pair', () => {
  const b = pairsBook(true);
  const roleId = reviewer(b);
  ok(b.run('set_role_action_rights', { roleId, blocked: ['approve_vendor_bill'] }));
  b.set('access.action_rights', 'off');
  assert.equal(b.run('set_role_action_rights', { roleId, blocked: [] }).error, 'sod_conflict');
  assert.equal(b.run('set_role_area', { roleId, rights: { unblock: ['approve_vendor_bill'] } }).error, 'sod_conflict');
});

// ---- The merge: the ten verbs that came with develop --------------------------------------------------------------------------------

test('HELD: the ten verbs of the merged trains stand in the words per area, are read as the viewed role, and no write runs in a view', () => {
  const b = book();
  b.set('access.preview_as_role', 'on');
  const NEW = { po_advice: 'read', po_last_prices: 'read', supplier_bonus_progress: 'read', supplier_minimum_list: 'read', supplier_minimum_set: 'write', po_hold: 'write', po_release: 'write', supplier_return_ask: 'write', supplier_return_agree: 'write', supplier_return_decline: 'write' };
  const listed = new Map(ok(b.run('list_actions')).actions.map((a) => [a.id, a]));
  const nothing = b.role('Leer', ['tasks.read']);
  const buyer = b.role('Einkauf', ['read_master_data']);
  for (const [name, kind] of Object.entries(NEW)) {
    const a = getAction(name);
    assert.equal(a.kind, kind, name);
    assert.equal(typeof listed.get(name)?.area, 'string', name);
    assert.equal(typeof listed.get(name)?.step, 'string', name);
    if (kind === 'write') {
      assert.equal(b.run(name, { asRole: 'owner' }).error, 'preview_read_only', name);
      continue;
    }
    assert.equal(b.run(name, { asRole: nothing }).error, 'permission_denied', name);
    assert.notEqual(b.run(name, { asRole: buyer }).error, 'permission_denied', name);
  }
  const words = new Set(ok(b.run('list_roles')).areas.flatMap((e) => e.rights.map((r) => r.id)));
  assert.deepEqual(CAPABILITY_IDS.filter((c) => !words.has(c)), []);
});
