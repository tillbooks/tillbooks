/**
 * ROUTE INDEPENDENCE OF THE ORIGIN GATE (G24 US-G24.46, slice K6b; rulings R33, R38, R40).
 *
 * A new scheduler step, added as a developer would, mints `scheduledOrigin('retainer')` (a step `ScheduledStepId`
 * does not have) and posts a monthly retainer Dr 1020 500.00 / Cr 3400 500.00 as the setter. Five routes reach the
 * manual door: `handleRest`, `callTool`, an `ACTIONS` lookup, the scheduler's `registryWrite` body (`getAction(...).run`)
 * and `call_tool`. Each answers `origin_not_admitted` with the verb, the kind and the step, and the journal has no row.
 * The same five with the host's origin, and with a request's seat re-actored to another actor, are refused the same
 * way; the retainer lines through the Dauerbuchungen origin are not bound to it; a kept port's origin is retired. A
 * seat's own call through each route posts as today. Through the seam at a drafting dial, a governed agent seat whose
 * call carries the host's origin is refused before anything is filed; a Vorschlag filed under its own seat releases as
 * today, and the same Vorschlag with its recorded filing origin edited is refused at the release.
 *
 * Synthetic by construction: the conformance fixture's own book, invented amounts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { fixture } from './conformance-contract.mjs';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { buildMcpServer, callTool } from '../../dist/api/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { hostOrigin, isRetiredOrigin, pluginOrigin, retireOrigin, ruleOrigin, scheduledOrigin, seatOrigin, withOrigin } from '../../dist/core/origin.js';
import { ORIGIN_RULES, isOriginGated } from '../../dist/api/origin.js';
import { runPluginToolCall } from '../../dist/core/plugins/sandbox.js';
import { listenStudioRouter, postAsStudio } from './studio-key-support.mjs';

const PERSON = 'studio';

function world() {
  const fx = fixture();
  const lines = [
    { account: fx.accId('1020'), debit: 50000 },
    { account: fx.accId('3400'), credit: 50000 },
  ];
  const input = (key) => ({ workspaceId: fx.workspaceId, date: '2026-07-01', source: 'manual', description: 'Retainer Juli', idempotencyKey: key, lines });
  const journalRows = () => fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(fx.workspaceId).n;
  const draftRows = () => fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(fx.workspaceId).n;
  return { fx, input, journalRows, draftRows };
}

const toolAnswer = (r) => JSON.parse(r.content[0].text);

/** The five routes to `post_entry`, each answering the verb's Result. */
const ROUTES = {
  handleRest: (deps, input) => handleRest('post_entry', input, deps).body,
  callTool: (deps, input) => toolAnswer(callTool(deps, 'post_entry', input)),
  actionsLookup: (deps, input) => ACTIONS.find((a) => a.name === 'post_entry').run(deps, input),
  registryWrite: (deps, input) => getAction('post_entry').run(deps, input),
  call_tool: (deps, input) => toolAnswer(callTool(deps, 'call_tool', { workspaceId: input.workspaceId, name: 'post_entry', args: input })),
};

function refusedEveryWay(t, deps, expect, keyPrefix) {
  const before = t.journalRows();
  for (const [route, run] of Object.entries(ROUTES)) {
    const r = run(deps, t.input(`${keyPrefix}-${route}`));
    assert.equal(r.ok, false, `${route}: ${JSON.stringify(r)}`);
    assert.equal(r.error, 'origin_not_admitted', `${route}: ${JSON.stringify(r)}`);
    for (const [k, v] of Object.entries(expect)) assert.equal(r[k], v, `${route}: ${k} in ${JSON.stringify(r)}`);
  }
  assert.equal(t.journalRows(), before, 'no route wrote a journal row');
}

test('every gated verb carries the gate, and every key of ORIGIN_RULES is a registered verb', () => {
  for (const verb of Object.keys(ORIGIN_RULES)) {
    const def = getAction(verb);
    assert.ok(def !== undefined, `${verb} is registered`);
    assert.equal(isOriginGated(def), true, `${verb} carries the gate's mark`);
  }
  for (const def of ACTIONS) if (ORIGIN_RULES[def.name] === undefined) assert.equal(isOriginGated(def), false, `${def.name} is not gated`);
});

test('a new step that mints its own origin is refused on all five routes, and nothing posts', () => {
  const t = world();
  const deps = { ...t.fx.deps, actor: PERSON };
  withOrigin(scheduledOrigin('retainer'), (origin) => refusedEveryWay(t, { ...deps, origin }, { verb: 'post_entry', kind: 'scheduled', step: 'retainer' }, 'ret'));
});

test('the host origin and a re-actored seat are refused on all five routes', () => {
  const t = world();
  const deps = { ...t.fx.deps, actor: PERSON };
  refusedEveryWay(t, { ...deps, origin: hostOrigin() }, { verb: 'post_entry', kind: 'host' }, 'host');
  refusedEveryWay(t, { ...deps, origin: seatOrigin('member_9', 'rest') }, { verb: 'post_entry', kind: 'seat', reason: 'seat_not_own' }, 'seat');
});

test('the retainer lines through the Dauerbuchungen origin are not bound to it; a kept port is retired', () => {
  const t = world();
  const deps = { ...t.fx.deps, actor: PERSON };
  withOrigin(scheduledOrigin('dauerbuchungen'), (origin) =>
    refusedEveryWay(t, { ...deps, origin }, { verb: 'post_entry', kind: 'scheduled', step: 'dauerbuchungen', reason: 'input_not_bound' }, 'dau'),
  );
  const kept = scheduledOrigin('dauerbuchungen');
  retireOrigin(kept);
  refusedEveryWay(t, { ...deps, origin: kept }, { verb: 'post_entry', kind: 'scheduled', step: 'dauerbuchungen', reason: 'origin_retired' }, 'kept');
});

test("a seat's own call posts through every route as today", () => {
  const t = world();
  const deps = { ...t.fx.deps, actor: PERSON, origin: seatOrigin(PERSON, 'rest') };
  for (const [route, run] of Object.entries(ROUTES)) {
    const before = t.journalRows();
    const r = run(deps, t.input(`own-${route}`));
    assert.equal(r.ok, true, `${route}: ${JSON.stringify(r)}`);
    assert.equal(t.journalRows(), before + 1, `${route} posted one entry`);
  }
});

test('through the seam at a drafting dial: the host origin is refused before filing; the seat files, releases, and an edited filing origin is refused', () => {
  const t = world();
  // The fixture's own `agent` is a governed seat; put the books family at `ask`, so its post_entry drafts.
  const owner = { ...t.fx.deps, actor: PERSON, origin: seatOrigin(PERSON, 'rest') };
  const dial = getAction('set_agent_dial').run(owner, { workspaceId: t.fx.workspaceId, capability: 'post', level: 'ask', idempotencyKey: 'dial-post-ask' });
  assert.equal(dial.ok, true, JSON.stringify(dial));
  const agent = { ...t.fx.deps, actor: 'agent' };

  const drafts = t.draftRows();
  const refused = toolAnswer(callTool({ ...agent, origin: hostOrigin() }, 'post_entry', t.input('seam-host')));
  assert.equal(refused.error, 'origin_not_admitted', JSON.stringify(refused));
  assert.equal(refused.kind, 'host');
  assert.equal(t.draftRows(), drafts, 'nothing is filed for a refused call');

  const filed = toolAnswer(callTool({ ...agent, origin: seatOrigin('agent', 'mcp') }, 'post_entry', t.input('seam-seat')));
  assert.equal(filed.ok, true, JSON.stringify(filed));
  const actionId = filed.actionId ?? filed.drafted?.actionId;
  assert.equal(typeof actionId, 'string', `the agent's call is filed as a Vorschlag: ${JSON.stringify(filed)}`);
  const recorded = t.fx.deps.store.db.prepare('SELECT filing_origin_json FROM agent_action WHERE id = ?').get(actionId).filing_origin_json;
  assert.deepEqual(JSON.parse(recorded), { kind: 'seat', actor: 'agent', via: 'mcp' }, 'the filing records its origin');

  // A second Vorschlag, its recorded filing origin edited to the retainer step: the release refuses it.
  const second = toolAnswer(callTool({ ...agent, origin: seatOrigin('agent', 'mcp') }, 'post_entry', t.input('seam-edited')));
  const editedId = second.actionId ?? second.drafted?.actionId;
  t.fx.deps.store.db.prepare('UPDATE agent_action SET filing_origin_json = ? WHERE id = ?').run(JSON.stringify({ kind: 'scheduled', step: 'retainer' }), editedId);
  const before = t.journalRows();
  const bad = getAction('approve_drafted_action').run(owner, { workspaceId: t.fx.workspaceId, actionId: editedId });
  assert.equal(bad.ok, false, JSON.stringify(bad));
  assert.match(JSON.stringify(bad), /origin_not_admitted/);
  assert.equal(t.journalRows(), before, 'the edited Vorschlag posts nothing');

  const good = getAction('approve_drafted_action').run(owner, { workspaceId: t.fx.workspaceId, actionId });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(t.journalRows(), before + 1, 'the Vorschlag filed under its own seat posts on release, as today');
});

/**
 * The opening positions take caller-named lines too (the caller census marks them `caller`, US-G24.46): each admits
 * the origins that reach it today and refuses the rest before any read or write.
 */
test('the opening positions are gated: the host, a step and a plugin are refused; a seat posts as today', () => {
  const t = world();
  const deps = { ...t.fx.deps, actor: PERSON };
  for (const verb of ['set_opening_balances', 'import_opening_balances', 'set_bank_opening_balance', 'migration_commit_step']) {
    assert.ok(ORIGIN_RULES[verb] !== undefined, `${verb} has a row`);
    assert.deepEqual(
      ORIGIN_RULES[verb].filter((o) => o !== 'seat' && o !== 'release' && o !== 'rule'),
      [],
      `${verb}: no step, plugin or host reaches an opening position today`,
    );
    for (const origin of [hostOrigin(), scheduledOrigin('dauerbuchungen'), pluginOrigin('plg_probe')]) {
      const r = getAction(verb).run({ ...deps, origin }, { workspaceId: t.fx.workspaceId, idempotencyKey: `${verb}-${origin.kind}` });
      assert.equal(r.error, 'origin_not_admitted', `${verb} under ${origin.kind}: ${JSON.stringify(r)}`);
      assert.equal(r.verb, verb);
    }
  }
  assert.deepEqual([...ORIGIN_RULES.set_bank_opening_balance], ['seat', 'release'], 'G01 denies a rule on set_bank_opening_balance');
  assert.deepEqual([...ORIGIN_RULES.migration_commit_step], ['seat', 'release'], 'G01 denies a rule on migration_commit_step');
  // A rule origin whose rule does not exist is refused by its binding, not by the row.
  const rule = getAction('set_opening_balances').run({ ...deps, origin: ruleOrigin('arl_nowhere', 'event') }, { workspaceId: t.fx.workspaceId, idempotencyKey: 'sob-rule' });
  assert.equal(rule.error, 'origin_not_admitted');
  assert.equal(rule.reason, 'rule_unknown');
  assert.equal(t.journalRows(), 0, 'nothing posted');
  // A seat's own call posts the opening position as today.
  const own = getAction('set_opening_balances').run({ ...deps, origin: seatOrigin(PERSON, 'rest') }, {
    workspaceId: t.fx.workspaceId,
    lines: [
      { account: t.fx.accId('1020'), debitMinor: 1250000 },
      { account: t.fx.accId('2800'), creditMinor: 1250000 },
    ],
    idempotencyKey: 'sob-own',
  });
  assert.equal(own.ok, true, JSON.stringify(own));
  assert.equal(t.journalRows(), 1);
});

test('the plugin sandbox mints a plugin origin per call, retired when the call returns; a gated verb refuses it', () => {
  const t = world();
  const seen = [];
  const invoke = (tool, input, actor, origin) => {
    seen.push(origin);
    assert.equal(isRetiredOrigin(origin), false, 'live during its call');
    return getAction(tool).run({ ...t.fx.deps, actor, origin }, input);
  };
  const r = runPluginToolCall(invoke, {
    grantedScopes: ['mcp_tool:list_accounts'],
    pluginActor: PERSON,
    pluginId: 'plg_probe',
    tool: 'list_accounts',
    input: { workspaceId: t.fx.workspaceId },
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(seen.length, 1);
  assert.deepEqual({ ...seen[0] }, { kind: 'plugin', pluginId: 'plg_probe' });
  assert.equal(isRetiredOrigin(seen[0]), true, 'retired once the call returned');
  // The bridge refuses the manual door itself (P3); were it reached, the gate refuses a plugin origin.
  const direct = getAction('post_entry').run({ ...t.fx.deps, actor: PERSON, origin: pluginOrigin('plg_probe') }, t.input('plugin-direct'));
  assert.equal(direct.error, 'origin_not_admitted');
  assert.equal(direct.kind, 'plugin');
  assert.equal(t.journalRows(), 0);
});

/**
 * A seat origin lives only for its request (US-G24.46: "the transport mints a seat origin per request and retires it
 * when that request ends"): the deps of a REST request kept past it post nothing, while the same lines through the
 * REST face in a request of their own post as today.
 */
test("a REST request's seat origin is retired when the request ends: its kept deps post nothing", async () => {
  const t = world();
  const host = await listenStudioRouter(t.fx.deps);
  const def = getAction('list_accounts');
  const original = def.run;
  let kept;
  def.run = (deps, input) => {
    kept = deps;
    return original.call(def, deps, input);
  };
  try {
    const listed = await postAsStudio(host.url, 'list_accounts', { workspaceId: t.fx.workspaceId }, host.studioKey);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.equal(kept.origin.kind, 'seat');
    assert.equal(isRetiredOrigin(kept.origin), true, 'retired once the request answered');
    const late = getAction('post_entry').run(kept, t.input('kept-rest'));
    assert.equal(late.error, 'origin_not_admitted', JSON.stringify(late));
    assert.equal(late.reason, 'origin_retired');
    assert.equal(t.journalRows(), 0, 'the kept deps posted nothing');
    const own = await postAsStudio(host.url, 'post_entry', t.input('own-rest'), host.studioKey);
    assert.equal(own.body.ok, true, JSON.stringify(own.body));
    assert.equal(t.journalRows(), 1, 'a request of its own posts as today');
  } finally {
    def.run = original;
    await host.close();
  }
});

/**
 * The same for an MCP request (critic K6B-L2: mutant MP, `tools/call` never retiring its seat, survived every suite).
 * The deps a `tools/call` ran under, kept past the call, post nothing; a `tools/call` of its own posts as today.
 */
test("an MCP request's seat origin is retired when the call returns: its kept deps post nothing", async () => {
  const t = world();
  const server = buildMcpServer(t.fx.deps, { pinnedActor: PERSON });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'k6b-l2', version: '1.0.0' });
  await client.connect(clientSide);
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const def = getAction('list_accounts');
  const original = def.run;
  let kept;
  def.run = (deps, input) => {
    kept = deps;
    return original.call(def, deps, input);
  };
  try {
    const listed = await call('list_accounts', { workspaceId: t.fx.workspaceId });
    assert.equal(listed.ok, true, JSON.stringify(listed).slice(0, 200));
    assert.deepEqual({ kind: kept.origin.kind, actor: kept.origin.actor, via: kept.origin.via }, { kind: 'seat', actor: PERSON, via: 'mcp' });
    assert.equal(isRetiredOrigin(kept.origin), true, 'retired once the call answered');
    const late = getAction('post_entry').run(kept, t.input('kept-mcp'));
    assert.equal(late.error, 'origin_not_admitted', JSON.stringify(late));
    assert.equal(late.reason, 'origin_retired');
    assert.equal(t.journalRows(), 0, 'the kept deps posted nothing');
    def.run = original;
    const own = await call('post_entry', t.input('own-mcp'));
    assert.equal(own.ok, true, JSON.stringify(own));
    assert.equal(t.journalRows(), 1, 'a call of its own posts as today');
  } finally {
    def.run = original;
    await client.close();
    await server.close();
  }
});

/**
 * The bank-sync worker's carried origin (critic K6B-L3): re-minted from the job for the job's run, and retired when
 * the job ends, so deps kept past the job post nothing.
 */
test("the bank-sync worker retires the origin it carried when the job ends", async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { makeApiDeps } = await import('../../dist/api/mcp.js');
  const { runBankSyncJob } = await import('../../dist/api/bank-sync-worker.js');
  const dir = mkdtempSync(join(tmpdir(), 'till-k6b-l3-'));
  const book = join(dir, 'till.db');
  makeApiDeps(book).store.close();
  const def = getAction('bank_sync');
  const original = def.run;
  let kept;
  def.run = (deps) => {
    kept = deps;
    assert.equal(isRetiredOrigin(deps.origin), false, 'live while the job runs');
    return { ok: true };
  };
  try {
    const r = await runBankSyncJob({ dbPath: book, input: { workspaceId: 'ws_none' }, actor: PERSON, origin: { kind: 'seat', actor: PERSON, via: 'rest' } });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual({ kind: kept.origin.kind, actor: kept.origin.actor, via: kept.origin.via }, { kind: 'seat', actor: PERSON, via: 'rest' });
    assert.equal(isRetiredOrigin(kept.origin), true, 'retired once the job ended');
  } finally {
    def.run = original;
    rmSync(dir, { recursive: true, force: true });
  }
});
