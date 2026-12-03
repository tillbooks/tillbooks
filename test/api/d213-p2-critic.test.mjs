// @ts-check
/**
 * D213 P2, the critic of 20.11.2026: its probes for R12 (agent idempotency key) and R13 (preview digests), kept
 * Each test states the behaviour the change CLAIMS; each red one was a finding, now held as fixed. All fixtures are synthetic.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool, callToolAsync } from '../../dist/api/mcp.js';
import { handleRestAsync } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { PREVIEW_PAIRS, previewCallFor } from '../../dist/api/preview-digest.js';
import { fixture, SCENARIOS } from './conformance-contract.mjs';
import { freshDeps, mintWorkspace } from './support.mjs';

const CONTACT = { partyRole: 'customer', name: 'Kundin AG' };
const pairOf = (commit) => /** @type {any} */ (PREVIEW_PAIRS.find((p) => p.commit === commit));
const run = (name, deps, input) => /** @type {any} */ (getAction(name)).run(deps, input);

/** Preview the scenario, then commit with `change` applied and the ORIGINAL digest. */
function commitChanged(commit, change) {
  const pair = pairOf(commit);
  const fx = fixture();
  const input = SCENARIOS[commit](fx);
  const shown = run(pair.preview, fx.deps, previewCallFor(pair, input));
  assert.equal(shown.ok, true, JSON.stringify(shown).slice(0, 300));
  const res = run(commit, fx.deps, { ...input, ...change, expectPreviewSha256: shown.previewSha256 });
  const entry = /** @type {any} */ (fx.deps.store.db.prepare('SELECT date, description FROM journal_entry WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1').get(fx.workspaceId));
  return { res, entry };
}

// --- R13: a mapped field the preview's answer never shows ---------------------------------------

test('R13 F1: set_bank_opening_balance with another date than previewed refuses preview_stale', () => {
  const { res, entry } = commitChanged('set_bank_opening_balance', { date: '2026-06-30' });
  assert.equal(res.error, 'preview_stale', `booked on ${entry?.date} with the digest of a 2026-01-01 preview: ${JSON.stringify(res).slice(0, 200)}`);
});

test('R13 F1: import_opening_balances with another asOf than previewed refuses preview_stale', () => {
  const { res, entry } = commitChanged('import_opening_balances', { asOf: '2026-06-30' });
  assert.equal(res.error, 'preview_stale', `opening position booked on ${entry?.date}: ${JSON.stringify(res).slice(0, 200)}`);
});

test('R13 F1: asset_dispose with another reason (the posted entry text) than previewed refuses preview_stale', () => {
  const { res, entry } = commitChanged('asset_dispose', { reason: 'Diebstahl, nicht Verkauf' });
  assert.equal(res.error, 'preview_stale', `posted "${entry?.description}": ${JSON.stringify(res).slice(0, 200)}`);
});

test('R13 F1: asset_dispose with other notes than previewed refuses preview_stale', () => {
  const { res, entry } = commitChanged('asset_dispose', { notes: 'ganz andere Notiz' });
  assert.equal(res.error, 'preview_stale', `posted "${entry?.description}": ${JSON.stringify(res).slice(0, 200)}`);
});

// --- R12: the doors the real transports use -----------------------------------------------------

test('R12: callToolAsync (what buildMcpServer runs for every tools/call) refuses a keyless agent write', async () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const res = JSON.parse(/** @type {any} */ ((await callToolAsync(deps, 'create_contact', { workspaceId, ...CONTACT })).content[0]).text);
  assert.equal(res.reason, 'required_for_agents', JSON.stringify(res));
  deps.store.close();
});

test('R12: handleRestAsync (what the local HTTP REST face runs) refuses a keyless agent write', async () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const res = await handleRestAsync('create_contact', { workspaceId, ...CONTACT }, deps);
  assert.equal(/** @type {any} */ (res.body).reason, 'required_for_agents', JSON.stringify(res.body));
  deps.store.close();
});

test('R12: a served agent-kind member (not the default agent actor) is held to the key; a served person is not', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const studio = { ...deps, actor: 'studio' };
  const bot = run('invite_member', studio, { workspaceId, email: 'bot@kritik.example', role: 'owner', kind: 'agent', idempotencyKey: 'c-inv-bot' });
  const person = run('invite_member', studio, { workspaceId, email: 'frau@kritik.example', role: 'owner', idempotencyKey: 'c-inv-p' });
  const served = (subject) => {
    const id = resolveServedActor(deps.store, subject);
    return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  };
  assert.equal(run('accept_invite', served('bot@kritik.example'), { token: bot.token }).ok, true);
  assert.equal(run('accept_invite', served('frau@kritik.example'), { token: person.token }).ok, true);
  const mcp = (d, n, a) => JSON.parse(/** @type {any} */ (callTool(d, n, a).content[0]).text);
  assert.equal(mcp(served('bot@kritik.example'), 'create_contact', { workspaceId, ...CONTACT }).reason, 'required_for_agents');
  for (const key of [123, null, {}, '   ']) {
    // A non-string key is already refused by the schema check (invalid_input on idempotencyKey); a blank one by R12.
    const res = mcp(served('bot@kritik.example'), 'create_contact', { workspaceId, ...CONTACT, idempotencyKey: key });
    assert.deepEqual([res.ok, res.error, res.field], [false, 'invalid_input', 'idempotencyKey'], `key ${JSON.stringify(key)}: ${JSON.stringify(res)}`);
  }
  const p = mcp(served('frau@kritik.example'), 'create_contact', { workspaceId, ...CONTACT });
  assert.equal(p.ok, true, JSON.stringify(p));
  deps.store.close();
});

test('R12 F2: a key-refused agent call lands in the A35 trace like every other agent call (agent-gate.ts fact 1)', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const calls = () => /** @type {any} */ (deps.store.db.prepare('SELECT count(*) AS n FROM agent_call WHERE verb = ?').get('create_contact')).n;
  callTool({ ...deps, actor: 'agent' }, 'create_contact', { workspaceId, ...CONTACT, idempotencyKey: 'c-traced' });
  const afterKeyed = calls();
  assert.equal(afterKeyed, 1, 'a keyed call is traced');
  callTool(deps, 'create_contact', { workspaceId, ...CONTACT });
  assert.equal(calls(), afterKeyed + 1, 'the keyless refusal left no agent_call row: the owner never sees the attempt');
  deps.store.close();
});

test('R13 F3: dispatch_preview shows the recipient the send will actually use (folded email)', () => {
  const pair = pairOf('send_invoice');
  const fx = fixture();
  const input = { ...SCENARIOS.send_invoice(fx), email: 'anders@fremd.example' };
  const shown = run(pair.preview, fx.deps, previewCallFor(pair, input));
  const res = run('send_invoice', fx.deps, { ...input, expectPreviewSha256: shown.previewSha256 });
  assert.equal(res.ok, true, JSON.stringify(res).slice(0, 200));
  const sentTo = fx.deps.emailRelay.sent.map((m) => m.to);
  assert.deepEqual(shown.messages.map((m) => m.recipient), sentTo, 'the preview message names one recipient, the mail went to another');
});

test('R12 F4: get_api_catalog (the essentials profile\'s only schema source) advertises the key as required, like tools/list', () => {
  const deps = freshDeps();
  const cat = run('get_api_catalog', deps, { names: ['create_contact'] });
  const text = JSON.stringify(cat);
  const lists = [...text.matchAll(/"required":\[([^\]]*)\]/g)].map((x) => x[1] ?? "").filter((l) => l.includes('partyRole'));
  assert.ok(lists.length > 0, text.slice(0, 600));
  for (const l of lists) assert.ok(l.includes('idempotencyKey'), `catalog required list: [${l}]`);
  deps.store.close();
});

// --- the fixes after the critic: draft resend, order, a refused recompute, the transaction -----------------

test('F6: an honest resend of a drafted call under the same key and digest answers that Vorschlag', () => {
  const pair = pairOf('record_payment');
  const fx = fixture();
  const input = SCENARIOS.record_payment(fx);
  const agent = { ...fx.deps, actor: 'agent' };
  const shown = run(pair.preview, agent, previewCallFor(pair, input));
  const first = JSON.parse(/** @type {any} */ (callTool(agent, 'record_payment', { ...input, expectPreviewSha256: shown.previewSha256 }).content[0]).text);
  assert.equal(first.drafted, true, JSON.stringify(first));
  // The book moves: the person records the same payment themselves.
  const moved = run('record_payment', { ...fx.deps, actor: 'studio' }, { ...input, idempotencyKey: 'f6-person' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  const restale = run(pair.preview, agent, previewCallFor(pair, input));
  assert.notEqual(restale.previewSha256, shown.previewSha256, 'premise: the book moved, the preview changed');
  const again = JSON.parse(/** @type {any} */ (callTool(agent, 'record_payment', { ...input, expectPreviewSha256: shown.previewSha256 }).content[0]).text);
  assert.equal(again.actionId, first.actionId, `the resend answers the same Vorschlag: ${JSON.stringify(again)}`);
  assert.equal(/** @type {any} */ (fx.deps.store.db.prepare("SELECT count(*) AS n FROM agent_action WHERE status = 'pending'").get()).n, 1);
});

test('F7: explain_permission and the call agree on the order: the key rule (a door) before bookAgain (the dispatch)', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const mcp = (n, a) => JSON.parse(/** @type {any} */ (callTool(deps, n, a).content[0]).text);
  const asked = mcp('explain_permission', { workspaceId, verb: 'create_contact', input: { ...CONTACT, bookAgain: true } });
  const real = mcp('create_contact', { workspaceId, ...CONTACT, bookAgain: true });
  assert.deepEqual([asked.reason, real.reason], ['idempotency_key_required', 'required_for_agents']);
  deps.store.close();
});

test('M17: a recompute the preview refuses never lets the commit on (a seat that may book but not read)', () => {
  const pair = pairOf('set_bank_opening_balance');
  const fx = fixture();
  const input = SCENARIOS.set_bank_opening_balance(fx);
  const studio = { ...fx.deps, actor: 'studio' };
  const role = run('define_role', studio, { workspaceId: fx.workspaceId, name: 'Nur Buchen', capabilities: ['post'], idempotencyKey: 'm17-role' });
  assert.equal(role.ok, true, JSON.stringify(role));
  const invited = run('invite_member', studio, { workspaceId: fx.workspaceId, email: 'm17@x.example', role: role.roleId, idempotencyKey: 'm17-inv' });
  assert.equal(run('accept_invite', { ...fx.deps, actor: 'buchhalter' }, { token: invited.token }).ok, true);
  const shown = run(pair.preview, studio, previewCallFor(pair, input));
  assert.equal(shown.ok, true, JSON.stringify(shown));
  const entries = () => /** @type {any} */ (fx.deps.store.db.prepare('SELECT count(*) AS n FROM journal_entry').get()).n;
  const before = entries();
  const res = run('set_bank_opening_balance', { ...fx.deps, actor: 'buchhalter' }, { ...input, expectPreviewSha256: shown.previewSha256 });
  assert.deepEqual([res.error, res.previewError], ['preview_stale', 'permission_denied'], JSON.stringify(res));
  assert.equal(entries(), before, 'nothing booked');
});

test('M11: a book-only commit recomputes in the SAME transaction that writes the booking', () => {
  const pair = pairOf('set_bank_opening_balance');
  assert.equal(pair.atomic, 'tx');
  const fx = fixture();
  const input = SCENARIOS.set_bank_opening_balance(fx);
  const shown = run(pair.preview, fx.deps, previewCallFor(pair, input));
  const store = fx.deps.store;
  const tx = store.tx.bind(store);
  let depth = 0;
  let outer = 0;
  /** @type {number[]} */ const previewReads = [];
  /** @type {number[]} */ const writes = [];
  store.tx = (fn) => { if (depth === 0) outer += 1; depth += 1; try { return tx(fn); } finally { depth -= 1; } };
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = (sql) => {
    if (/FROM bank_account/i.test(sql)) previewReads.push(depth > 0 ? outer : -1);
    if (/INSERT INTO journal_entry\b/i.test(sql)) writes.push(depth > 0 ? outer : -1);
    return prepare(sql);
  };
  try {
    const res = run('set_bank_opening_balance', fx.deps, { ...input, expectPreviewSha256: shown.previewSha256 });
    assert.equal(res.ok, true, JSON.stringify(res));
  } finally {
    store.tx = tx;
    store.db.prepare = prepare;
  }
  assert.ok(writes.length > 0 && previewReads.length > 0, `premise: ${previewReads} / ${writes}`);
  // The FIRST bank_account read is the recompute (the commit's own reads follow it).
  assert.equal(previewReads[0], writes[0], `the recompute (outer tx ${previewReads}) and the booking (outer tx ${writes}) share one transaction`);
});

test('F4: compose_entry is accounted for, and every preview-like read is paired or excluded', async () => {
  const { ACTIONS } = await import('../../dist/api/registry.js');
  const { PREVIEW_EXCLUDED, looksLikePreview } = await import('../../dist/api/preview-digest.js');
  assert.ok(PREVIEW_EXCLUDED.compose_entry);
  // The guard's population names compose_* itself, so a new compose verb is held to the lists too.
  assert.equal(looksLikePreview('compose_entry'), true);
  assert.equal(looksLikePreview('compose_anything_new'), true);
  const paired = new Set(PREVIEW_PAIRS.map((p) => p.preview));
  const loose = ACTIONS.filter((a) => looksLikePreview(a.name) && !paired.has(a.name) && PREVIEW_EXCLUDED[a.name] === undefined).map((a) => a.name);
  assert.deepEqual(loose, []);
});

test('N2 guard: a mapped field is an account reference on both sides of a pair or on neither', async () => {
  // `askedOf` resolves account numbers with the PREVIEW's schema, while the commit's dispatch resolves them with
  // its own before the recompute. Today no mapped field is an account reference at all (so the resolve is a
  // no-op, an equivalent mutation); a pair where only one side resolves would refuse honest calls as stale.
  const { ACTIONS } = await import('../../dist/api/registry.js');
  const { schemaHasAccountRefs } = await import('../../dist/api/input-boundary.js');
  const byName = new Map(ACTIONS.map((a) => [a.name, a]));
  const isRef = (a, field) => schemaHasAccountRefs({ properties: { [field]: a.inputSchema.properties[field] } });
  const uneven = [];
  for (const p of PREVIEW_PAIRS) {
    const commit = /** @type {any} */ (byName.get(p.commit));
    const preview = /** @type {any} */ (byName.get(p.preview));
    for (const [from, to] of Object.entries(p.fields)) if (isRef(commit, from) !== isRef(preview, to)) uneven.push(`${p.commit}.${from} -> ${p.preview}.${to}`);
  }
  assert.deepEqual(uneven, []);
});

test('N8: the door\'s trace row of a key refusal strips every secret-named field, at any depth', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  // Assembled at run time, so no scanner reads a literal credential in this file (the publish gitleaks step).
  const secret = ['n8', 'probe', 'value', '0123456789'].join('-');
  // A secret-named field the agent should never have sent, top level and nested: the row must not keep it.
  const res = JSON.parse(/** @type {any} */ (callTool(deps, 'create_contact', { workspaceId, ...CONTACT, feedToken: secret, notes: { token: secret } }).content[0]).text);
  assert.equal(res.reason, 'required_for_agents', JSON.stringify(res));
  const rows = /** @type {any[]} */ (deps.store.db.prepare("SELECT args_json, mode FROM agent_call WHERE verb = 'create_contact'").all());
  assert.equal(rows.length, 1);
  assert.equal(rows[0].mode, 'deny');
  assert.ok(!rows[0].args_json.includes(secret), `the trace kept a secret: ${rows[0].args_json}`);
  deps.store.close();
});

// --- critic round 2 LOWs ----------------------------------------------------------------------------------

test('r2: a null field digests like an absent one on either side', () => {
  const pair = pairOf('record_payment');
  const fx = fixture();
  const input = SCENARIOS.record_payment(fx);
  const shown = run(pair.preview, fx.deps, { ...previewCallFor(pair, input), reference: null });
  const { reference: _omitted, ...withoutRef } = input;
  const res = run('record_payment', { ...fx.deps, actor: 'studio' }, { ...withoutRef, expectPreviewSha256: shown.previewSha256 });
  assert.equal(res.ok, true, JSON.stringify(res));
});

test('r2: explain answers for the verb call_tool names, and for a verb that keeps its own tool', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const mcp = (n, a) => JSON.parse(/** @type {any} */ (callTool(deps, n, a).content[0]).text);
  const nested = mcp('explain_permission', { workspaceId, verb: 'call_tool', input: { name: 'create_contact', args: { workspaceId, ...CONTACT } } });
  assert.deepEqual([nested.verdict, nested.reason, nested.via], ['refuse', 'idempotency_key_required', 'call_tool']);
  const real = mcp('call_tool', { workspaceId, name: 'create_contact', args: { workspaceId, ...CONTACT } });
  assert.equal(real.reason, 'required_for_agents');
  const own = mcp('explain_permission', { workspaceId, verb: 'call_tool', input: { name: 'bank_sync', args: {} } });
  assert.deepEqual([own.verdict, own.reason], ['refuse', 'call_tool_not_dispatchable']);
  deps.store.close();
});

test('r2 / N6: a resend whose Vorschlag is held is answered; one whose Vorschlag went stale is checked again', () => {
  const pair = pairOf('record_payment');
  const fx = fixture();
  const input = SCENARIOS.record_payment(fx);
  const agent = { ...fx.deps, actor: 'agent' };
  const studio = { ...fx.deps, actor: 'studio' };
  assert.equal(run('settings_set', studio, { workspaceId: fx.workspaceId, key: 'agent.require_preview_digest', value: 'on', reason: 'r2', idempotencyKey: 'r2-on' }).ok, true);
  const shown = run(pair.preview, agent, previewCallFor(pair, input));
  const mcp = (n, a) => JSON.parse(/** @type {any} */ (callTool(agent, n, a).content[0]).text);
  const first = mcp('record_payment', { ...input, expectPreviewSha256: shown.previewSha256 });
  assert.equal(first.drafted, true, JSON.stringify(first));
  // explain no longer says preview_digest_required for a key the Vorschlag holds.
  const asked = mcp('explain_permission', { workspaceId: fx.workspaceId, verb: 'record_payment', input: { ...input } });
  assert.notEqual(asked.reason, 'preview_digest_required', JSON.stringify(asked));
  // The Vorschlag goes stale and the book moves: the same key is checked again, never waved through.
  fx.deps.store.db.prepare("UPDATE agent_action SET status = 'stale' WHERE id = ?").run(first.actionId);
  assert.equal(run('record_payment', studio, { ...input, idempotencyKey: 'r2-person' }).ok, true);
  const again = mcp('record_payment', { ...input, expectPreviewSha256: shown.previewSha256 });
  assert.equal(again.ok, false, JSON.stringify(again));
});

test('r3: explain answers call_tool in the workspace the nested call acts in, never another one', () => {
  const deps = freshDeps();
  const studio = { ...deps, actor: 'studio' };
  const A = mintWorkspace(deps, 'A AG', 'r3-ws-a');
  const B = mintWorkspace(deps, 'B AG', 'r3-ws-b');
  const mcp = (d, n, a) => JSON.parse(/** @type {any} */ (callTool(d, n, a).content[0]).text);
  assert.equal(mcp(studio, 'set_agent_dial', { workspaceId: B.workspaceId, capability: 'post', level: 'auto', idempotencyKey: 'r3-da' }).ok, true);
  const entry = (ws, key) => ({
    workspaceId: ws.workspaceId, date: '2026-03-01', source: 'manual', description: 'Büro', idempotencyKey: key,
    lines: [{ account: ws.accId('6500'), debit: 5000 }, { account: ws.accId('1000'), credit: 5000 }],
  });
  // Asked in A about a posting in B: refused, with where to ask.
  const wrongWs = mcp(deps, 'explain_permission', { workspaceId: A.workspaceId, verb: 'call_tool', input: { name: 'post_entry', args: entry(B, 'r3-b1') } });
  assert.deepEqual([wrongWs.ok, wrongWs.error, wrongWs.actsIn], [false, 'invalid_input', B.workspaceId]);
  // Asked in B, where the dial is auto: execute, and the real call executes.
  const inB = mcp(deps, 'explain_permission', { workspaceId: B.workspaceId, verb: 'call_tool', input: { name: 'post_entry', args: entry(B, 'r3-b2') } });
  const realB = mcp(deps, 'call_tool', { workspaceId: B.workspaceId, name: 'post_entry', args: entry(B, 'r3-b2') });
  assert.deepEqual([inB.verdict, realB.ok, realB.drafted], ['execute', true, undefined], JSON.stringify(realB).slice(0, 200));
  // Asked in A, where the dial asks: draft, and the real call drafts.
  const inA = mcp(deps, 'explain_permission', { workspaceId: A.workspaceId, verb: 'call_tool', input: { name: 'post_entry', args: entry(A, 'r3-a1') } });
  const realA = mcp(deps, 'call_tool', { workspaceId: A.workspaceId, name: 'post_entry', args: entry(A, 'r3-a1') });
  assert.deepEqual([inA.verdict, realA.drafted], ['draft', true]);
  // No workspace in the nested arguments: the real refusal.
  const { workspaceId: _w, ...noWs } = entry(A, 'r3-none');
  const asked = mcp(deps, 'explain_permission', { workspaceId: A.workspaceId, verb: 'call_tool', input: { name: 'post_entry', args: noWs } });
  const real = mcp(deps, 'call_tool', { workspaceId: A.workspaceId, name: 'post_entry', args: noWs });
  assert.deepEqual([asked.verdict, asked.reason, real.error], ['refuse', 'invalid_input', 'invalid_input']);
  deps.store.close();
});
