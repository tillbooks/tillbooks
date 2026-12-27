/**
 * THE BRAND OF A DISPATCH ORIGIN (G24 US-G24.46, slice K6b; critic K6B-R4-M1).
 *
 * An origin is the object a constructor of `core/origin.ts` made, never its shape. Whatever only looks like one (a
 * literal, a spread, a clone, an heir, a proxy, one of a second copy of the module) is refused by every gated verb on
 * every route before anything of it is read, and posts and files nothing. What crosses a boundary (a Vorschlag's
 * record, a bank worker's job) is a record; the receiving side mints its own from it, and a forged or retired origin is
 * never written down as one it could mint.
 *
 * Synthetic by construction: the conformance fixture's own book, invented amounts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { fixture } from './conformance-contract.mjs';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { createBankSyncOffload } from '../../dist/api/bank-sync-offload.js';
import { ORIGIN_RULES } from '../../dist/api/origin.js';
import { enqueueDraftedAction } from '../../dist/core/agent/draftedActions.js';
import { makeContext } from '../../dist/core/context.js';
import * as O from '../../dist/core/origin.js';

const PERSON = 'studio';
const PLAIN = { kind: 'seat', actor: PERSON, via: 'rest' };

function world() {
  const fx = fixture();
  const lines = [{ account: fx.accId('1020'), debit: 50000 }, { account: fx.accId('3400'), credit: 50000 }];
  const input = (key) => ({ workspaceId: fx.workspaceId, date: '2026-07-01', source: 'manual', description: 'Markenprobe', idempotencyKey: key, lines });
  const count = (table) => fx.deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(fx.workspaceId).n;
  return { fx, input, rows: () => [count('journal_entry'), count('agent_action')] };
}

const toolAnswer = (r) => JSON.parse(r.content[0].text);
const ROUTES = {
  handleRest: (deps, input) => handleRest('post_entry', input, deps).body,
  callTool: (deps, input) => toolAnswer(callTool(deps, 'post_entry', input)),
  actionsLookup: (deps, input) => ACTIONS.find((a) => a.name === 'post_entry').run(deps, input),
  registryWrite: (deps, input) => getAction('post_entry').run(deps, input),
  call_tool: (deps, input) => toolAnswer(callTool(deps, 'call_tool', { workspaceId: input.workspaceId, name: 'post_entry', args: input })),
};

const live = () => O.seatOrigin(PERSON, 'rest');
const retired = () => O.withOrigin(live(), (o) => o);
/** A proxy every trap of which throws: a gate that reads anything of it blows up instead of refusing. */
const deaf = (target) => new Proxy(target, new Proxy({}, { get: () => () => { throw new Error('the gate read a forged origin'); } }));

/** Everything that looks like a live seat of the person, and is none. */
const FORGED = {
  'a plain literal': () => ({ ...PLAIN }),
  'a frozen literal': () => Object.freeze({ ...PLAIN }),
  'a spread of a live origin': () => ({ ...live() }),
  'a structuredClone of a live origin': () => structuredClone(live()),
  'a JSON round trip of a live origin': () => JSON.parse(JSON.stringify(live())),
  'a spread of a retired origin': () => ({ ...retired() }),
  'a structuredClone of a retired origin': () => structuredClone(retired()),
  'an heir of a live origin': () => Object.create(live()),
  'a literal given a live origin as its prototype': () => Object.setPrototypeOf({ ...PLAIN }, live()),
  'a proxy around a live origin': () => new Proxy(live(), {}),
  'a proxy around a live origin whose traps throw': () => deaf(live()),
  'a proxy that answers live for a retired origin': () => new Proxy(retired(), {}),
  'an object whose fields are getters': () => Object.defineProperty({ actor: PERSON, via: 'rest' }, 'kind', { get: () => { throw new Error('the gate read a forged origin'); } }),
  'a string': () => 'seat',
};

test('every constructor and the record parser mint a frozen origin, and nothing else is one', () => {
  const minted = [
    O.seatOrigin(PERSON, 'rest'), O.scheduledOrigin('autobook'), O.ruleOrigin('arl_1', 'event'), O.ruleOrigin('arl_1', 'retry', 'arun_1'),
    O.releaseOrigin('act_1', 'person'), O.pluginOrigin('plg_1'), O.hostOrigin(),
  ];
  for (const origin of minted) {
    for (const o of [origin, O.parseOriginRecord(O.originRecord(origin))]) {
      assert.equal(O.isMintedOrigin(o), true, o.kind);
      assert.equal(Object.isFrozen(o), true, `${o.kind}: a minted origin cannot be turned into another`);
      assert.deepEqual({ ...o }, { ...origin });
    }
  }
  for (const [name, forge] of Object.entries(FORGED)) assert.equal(O.isMintedOrigin(forge()), false, name);
  for (const nothing of [null, undefined, 1, Symbol.iterator]) assert.equal(O.isMintedOrigin(nothing), false);
});

test('a forged origin posts and files nothing: every shape, every route, and nothing of it is read', () => {
  const t = world();
  const before = t.rows();
  for (const [name, forge] of Object.entries(FORGED)) {
    for (const [route, run] of Object.entries(ROUTES)) {
      const r = run({ ...t.fx.deps, actor: PERSON, origin: forge() }, t.input(`${name}-${route}`));
      assert.deepEqual([r.ok, r.error, r.reason, r.kind], [false, 'origin_not_admitted', 'origin_not_minted', null], `${name}, ${route}: ${JSON.stringify(r)}`);
    }
  }
  assert.deepEqual(t.rows(), before);
  for (const [route, run] of Object.entries(ROUTES)) assert.equal(run({ ...t.fx.deps, actor: PERSON, origin: live() }, t.input(`live-${route}`)).ok, true, `${route}: a minted seat posts as today`);
  assert.equal(t.rows()[0], before[0] + Object.keys(ROUTES).length);
});

test('every gated verb refuses a forged origin, `run` and `runAsync`', async () => {
  const t = world();
  const before = t.rows();
  for (const verb of Object.keys(ORIGIN_RULES)) {
    const def = getAction(verb);
    const deps = { ...t.fx.deps, actor: PERSON, origin: { ...PLAIN } };
    const input = { workspaceId: t.fx.workspaceId, idempotencyKey: `forged-${verb}` };
    assert.equal(def.run(deps, input).reason, 'origin_not_minted', verb);
    if (def.runAsync !== undefined) assert.equal((await def.runAsync(deps, input)).reason, 'origin_not_minted', `${verb} async`);
  }
  assert.deepEqual(t.rows(), before);
});

test('at filing: a gated Vorschlag under a forged origin is refused, and any other records the host, never the forgery', () => {
  const t = world();
  const ctx = (origin) => makeContext(t.fx.deps.store, { workspaceId: t.fx.workspaceId, actor: 'agent', clock: t.fx.deps.clock, ids: t.fx.deps.ids, origin });
  const file = (origin, actionTool, key) => enqueueDraftedAction(ctx(origin), { actionTool, payload: t.input(key), dialCapability: null, idempotencyKey: key });
  const forged = { kind: 'seat', actor: 'agent', via: 'mcp' };
  const before = t.rows();
  assert.equal(file(forged, 'post_entry', 'f-1').reason, 'origin_not_minted');
  assert.deepEqual(t.rows(), before);
  const recorded = (r) => JSON.parse(t.fx.deps.store.db.prepare('SELECT filing_origin_json AS j FROM agent_action WHERE id = ?').get(r.actionId).j);
  const other = file(forged, 'create_contact', 'f-2');
  assert.equal(other.ok, true, JSON.stringify(other));
  assert.deepEqual(recorded(other), { kind: 'host' });
  const own = file(O.seatOrigin('agent', 'mcp'), 'post_entry', 'f-3');
  assert.equal(own.ok, true, JSON.stringify(own));
  assert.deepEqual(recorded(own), forged, 'a minted seat is recorded as today');
});

test('a second copy of the module mints for itself only: its origins are refused here, and its records are re-minted here', async () => {
  const t = world();
  const other = await import(new URL('../../dist/core/origin.js?second-copy', import.meta.url).href);
  assert.notEqual(other.seatOrigin, O.seatOrigin, 'premise: two copies');
  const foreign = other.seatOrigin(PERSON, 'rest');
  assert.equal(other.isMintedOrigin(foreign), true);
  assert.equal(getAction('post_entry').run({ ...t.fx.deps, actor: PERSON, origin: foreign }, t.input('c-1')).reason, 'origin_not_minted');
  const received = O.parseOriginRecord(structuredClone(other.originRecord(foreign)));
  assert.equal(getAction('post_entry').run({ ...t.fx.deps, actor: PERSON, origin: received }, t.input('c-2')).ok, true);
});

test("the bank worker's job carries the record of a live origin only: a forged or a retired one travels as the host's", async () => {
  const t = world();
  const jobs = [];
  const run = createBankSyncOffload({
    dbPath: '/nowhere/book.db',
    createWorker: (_url, { workerData }) => {
      jobs.push(structuredClone(workerData));
      const worker = Object.assign(new EventEmitter(), { terminate: async () => 0 });
      setImmediate(() => worker.emit('message', { result: { ok: true } }));
      return worker;
    },
  });
  for (const origin of [live(), O.hostOrigin(), { ...PLAIN }, retired()]) {
    assert.equal((await run({ ...t.fx.deps, actor: PERSON, origin }, { workspaceId: t.fx.workspaceId })).ok, true);
  }
  assert.deepEqual(jobs.map((j) => j.origin), [PLAIN, { kind: 'host' }, { kind: 'host' }, { kind: 'host' }]);
});
