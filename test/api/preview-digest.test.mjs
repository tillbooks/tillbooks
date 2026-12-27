/**
 * D213 (R13 of the MCP-first audit): preview digests. Every preview paired with a commit answers
 * `previewSha256`; the commit takes `expectPreviewSha256` and refuses `preview_stale`, writing nothing, when what
 * it would do now differs from that preview. Held for every pair off its conformance scenario, on a moved book
 * and a changed input, through a drafted call approved later, on both doors, and under the owner's setting
 * `agent.require_preview_digest`. All fixtures are synthetic.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import {
  PREVIEW_PAIRS,
  PREVIEW_EXCLUDED,
  TRANSPORT_FIELDS,
  REQUIRE_PREVIEW_DIGEST_SETTING,
  looksLikePreview,
  previewCallFor,
  foldedFieldsOf,
} from '../../dist/api/preview-digest.js';
import { settingDef as getSettingDef } from '../../dist/core/settings/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { fixture, SCENARIOS } from './conformance-contract.mjs';
import { freshDeps, mintWorkspace } from './support.mjs';

const mcp = (deps, name, args) => JSON.parse(callTool(deps, name, args).content[0].text);
const STALE_DIGEST = 'f'.repeat(64);

/** Every table's row count: "nothing written" is a statement about every table, not the one we expect. */
function snapshot(deps) {
  const tables = deps.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  const out = {};
  for (const { name } of tables) out[name] = deps.store.db.prepare(`SELECT count(*) AS n FROM "${name}"`).get().n;
  return out;
}

const count = (deps, sql, ...args) => deps.store.db.prepare(sql).get(...args).n;
const entries = (deps, workspaceId) => count(deps, 'SELECT count(*) AS n FROM journal_entry WHERE workspace_id = ?', workspaceId);

/** A pair's world: the commit's conformance scenario, the preview input mapped from it. */
function world(pair) {
  const fx = fixture();
  const input = SCENARIOS[pair.commit](fx);
  const previewInput = previewCallFor(pair, input);
  return { fx, input, previewInput };
}

const preview = (deps, pair, previewInput) => getAction(pair.preview).run(deps, previewInput);

// --- the table against the registry ---------------------------------------------------------------

test('every preview verb is paired with its commit or excluded with a reason', () => {
  const paired = new Set(PREVIEW_PAIRS.map((p) => p.preview));
  const unclassified = ACTIONS.filter((a) => looksLikePreview(a.name) && !paired.has(a.name) && PREVIEW_EXCLUDED[a.name] === undefined).map((a) => a.name);
  assert.deepEqual(unclassified, [], 'a new preview verb must join PREVIEW_PAIRS or PREVIEW_EXCLUDED in src/api/preview-digest.ts');
  for (const [name, reason] of Object.entries(PREVIEW_EXCLUDED)) {
    assert.ok(getAction(name) !== undefined, `${name}: excluded but not registered`);
    assert.ok(reason.length > 20, `${name}: an exclusion says why`);
  }
  assert.ok(PREVIEW_PAIRS.length >= 15, `${PREVIEW_PAIRS.length} pairs`);
  for (const name of ['record_payment', 'import_opening_balances', 'import_bank_statement', 'asset_dispose', 'vat_settlement_post']) {
    assert.ok(PREVIEW_PAIRS.some((p) => p.commit === name), `${name} is paired`);
  }
});

test('every commit field is mapped to the preview, folded into the digest, named commit-only, or transport', () => {
  for (const pair of PREVIEW_PAIRS) {
    const commit = getAction(pair.commit);
    const previewDef = getAction(pair.preview);
    assert.equal(previewDef.kind, 'read', pair.preview);
    assert.equal(commit.kind, 'write', pair.commit);
    const classified = new Set([...Object.keys(pair.fields), ...(pair.folded ?? []), ...Object.keys(pair.commitOnly), ...TRANSPORT_FIELDS]);
    const loose = Object.keys(commit.inputSchema.properties).filter((f) => !classified.has(f));
    assert.deepEqual(loose, [], `${pair.commit}: fields neither mapped, folded, commit-only nor transport`);
    for (const to of [...Object.values(pair.fields), ...Object.keys(pair.fixed ?? {}), ...(pair.folded ?? [])]) {
      assert.ok(to in previewDef.inputSchema.properties, `${pair.preview} takes ${to}`);
    }
    assert.deepEqual(commit.inputSchema.properties.expectPreviewSha256?.type, 'string', `${pair.commit} declares expectPreviewSha256`);
    assert.ok(!commit.inputSchema.required.includes('expectPreviewSha256'), `${pair.commit}: the digest stays optional in the registry`);
    assert.match(previewDef.summary, /previewSha256/, `${pair.preview} says it answers previewSha256`);
    assert.match(commit.summary, /expectPreviewSha256/, `${pair.commit} says it takes expectPreviewSha256`);
    if (pair.atomic === 'before') assert.ok((pair.why ?? '').length > 0, `${pair.commit}: atomic before says why`);
  }
});

test('only fields that cannot change what is booked or sent stay outside the digest, each with its reason', () => {
  // The whole list, so a new commit-only field is a reviewed edit here. A field that changes what is booked or
  // sent (a recipient, a scope, a date, a mapping, a duplicate rule, an intent) is folded or mapped, never here.
  const outside = Object.fromEntries(PREVIEW_PAIRS.filter((p) => Object.keys(p.commitOnly).length > 0).map((p) => [p.commit, Object.keys(p.commitOnly).sort()]));
  assert.deepEqual(outside, {
    record_payment: ['duplicateReasonFor', 'expectedRefundOver'],
    create_payment_batch: ['confirmConversion', 'setOffOnly'],
    import_opening_balances: ['dryRun'],
    import_bank_statement: ['fileName'],
    asset_reduce_cost: ['description', 'reason'],
    goods_receipt_post: ['overrideBlock', 'overrideReason', 'reason'],
    po_amendment_apply: ['actor', 'reason'],
    send_invoice: ['confirmed', 'withoutPaymentPartReason'],
    send_dunning_run: ['confirmed'],
  });
  for (const p of PREVIEW_PAIRS) for (const [f, why] of Object.entries(p.commitOnly)) assert.ok(why.length > 30, `${p.commit}.${f}: says why`);
  const covered = (commit, field) => {
    const p = PREVIEW_PAIRS.find((x) => x.commit === commit);
    return field in p.fields || (p.folded ?? []).includes(field);
  };
  for (const [commit, field] of [
    ['send_invoice', 'email'],
    ['install_plugin', 'grantedScopes'],
    ['import_bank_statement', 'saveMapping'],
    ['import_bank_statement', 'allowDuplicateEntries'],
    ['landed_cost_allocate_confirm', 'effectiveDate'],
    ['goods_receipt_post', 'rest'],
    ['record_payment', 'intent'],
  ]) {
    assert.ok(covered(commit, field), `${commit}.${field} is inside the digest`);
  }
});

// --- every pair, off its conformance scenario -----------------------------------------------------

for (const pair of PREVIEW_PAIRS) {
  test(`${pair.preview} -> ${pair.commit}: same book and input give one digest, and the commit with it does what it does without it`, () => {
    const w = world(pair);
    const first = preview(w.fx.deps, pair, w.previewInput);
    assert.equal(first.ok, true, JSON.stringify(first).slice(0, 400));
    assert.match(first.previewSha256, /^[0-9a-f]{64}$/);
    const again = preview(w.fx.deps, pair, w.previewInput);
    assert.equal(again.previewSha256, first.previewSha256, 'the same preview twice gives the same digest');
    // An hour later on the same day: a clock reading is never part of what the commit does.
    const later = preview({ ...w.fx.deps, clock: fixedClock('2026-07-16T01:00:00.000Z') }, pair, w.previewInput);
    assert.equal(later.previewSha256, first.previewSha256, 'the clock does not move the digest');

    const withDigest = getAction(pair.commit).run(w.fx.deps, { ...w.input, expectPreviewSha256: first.previewSha256 });
    const twin = world(pair);
    const without = getAction(pair.commit).run(twin.fx.deps, twin.input);
    assert.equal(withDigest.ok, without.ok, `${pair.commit}: ${JSON.stringify(withDigest).slice(0, 400)}`);
    assert.equal(withDigest.ok, true, `${pair.commit}: ${JSON.stringify(withDigest).slice(0, 400)}`);
    assert.deepEqual(snapshot(w.fx.deps), snapshot(twin.fx.deps), 'the digest changes nothing the commit writes');
  });

  test(`${pair.preview} -> ${pair.commit}: a digest that no longer matches refuses preview_stale and writes nothing`, () => {
    const w = world(pair);
    const before = snapshot(w.fx.deps);
    const res = getAction(pair.commit).run(w.fx.deps, { ...w.input, expectPreviewSha256: STALE_DIGEST });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'preview_stale', JSON.stringify(res));
    assert.equal(res.preview, pair.preview);
    assert.equal('previewSha256' in res, false, 'the refusal never hands over the new digest: the agent previews again');
    assert.deepEqual(snapshot(w.fx.deps), before, 'nothing written');
    if (w.fx.deps.emailRelay !== undefined) assert.equal(w.fx.deps.emailRelay.sent.length, 0, 'nothing sent');
  });
}

// --- the folded fields: changed between preview and commit, the commit refuses -------------------

/** A value for each folded field that differs from what its scenario passes. */
const CHANGED = {
  email: 'jemand-anders@versand.example',
  grantedScopes: ['files.read'],
  saveMapping: true,
  allowDuplicateEntries: true,
  effectiveDate: '2026-07-01',
  intent: 'post_payment',
  rest: 'close',
  refundReason: 'Kulanz',
  bankAccountId: 'bank_anderes',
};

for (const pair of PREVIEW_PAIRS) {
  for (const field of pair.folded ?? []) {
    test(`${pair.commit}.${field}: changed between preview and commit refuses preview_stale and writes nothing`, () => {
      const w = world(pair);
      assert.ok(foldedFieldsOf(pair.preview).includes(field));
      // Previewed with the field left out (or as the scenario has it), committed with another value.
      const previewed = { ...w.input };
      delete previewed[field];
      const committed = { ...w.input, [field]: w.input[field] ?? CHANGED[field] };
      if (field !== 'intent' && w.input[field] !== undefined) committed[field] = CHANGED[field];
      const shown = preview(w.fx.deps, pair, previewCallFor(pair, previewed));
      assert.equal(shown.ok, true, JSON.stringify(shown).slice(0, 300));
      const before = snapshot(w.fx.deps);
      const res = getAction(pair.commit).run(w.fx.deps, { ...committed, expectPreviewSha256: shown.previewSha256 });
      assert.equal(res.error, 'preview_stale', JSON.stringify(res).slice(0, 300));
      assert.deepEqual(snapshot(w.fx.deps), before, 'nothing written');
      if (w.fx.deps.emailRelay !== undefined) assert.equal(w.fx.deps.emailRelay.sent.length, 0, 'nothing sent');
      // The same value previewed: the preview shows it back and the digest holds.
      const matching = preview(w.fx.deps, pair, previewCallFor(pair, committed));
      assert.deepEqual(matching.commitFields?.[field], committed[field], 'the preview shows the field back');
      const held = getAction(pair.commit).run(w.fx.deps, { ...committed, expectPreviewSha256: matching.previewSha256 });
      assert.notEqual(held.error, 'preview_stale', JSON.stringify(held).slice(0, 300));
    });
  }
}

test('send_invoice: a swapped recipient refuses, and no mail leaves', () => {
  const pair = PREVIEW_PAIRS.find((p) => p.commit === 'send_invoice');
  const w = world(pair);
  const shown = preview(w.fx.deps, pair, previewCallFor(pair, { ...w.input, email: 'buchhaltung@versand.example' }));
  assert.equal(shown.commitFields.email, 'buchhaltung@versand.example');
  const before = snapshot(w.fx.deps);
  const res = getAction('send_invoice').run(w.fx.deps, { ...w.input, email: 'angreifer@fremd.example', expectPreviewSha256: shown.previewSha256 });
  assert.equal(res.error, 'preview_stale', JSON.stringify(res));
  assert.equal(w.fx.deps.emailRelay.sent.length, 0, 'nothing sent');
  assert.deepEqual(snapshot(w.fx.deps), before);
});

test('install_plugin: wider scopes than previewed refuse, and nothing is installed', () => {
  const pair = PREVIEW_PAIRS.find((p) => p.commit === 'install_plugin');
  const w = world(pair);
  const shown = preview(w.fx.deps, pair, previewCallFor(pair, { ...w.input, grantedScopes: ['files.read'] }));
  assert.deepEqual(shown.commitFields.grantedScopes, ['files.read']);
  const plugins = count(w.fx.deps, 'SELECT count(*) AS n FROM plugin_manifests');
  const before = snapshot(w.fx.deps);
  const res = getAction('install_plugin').run(w.fx.deps, { ...w.input, grantedScopes: ['files.read', 'contacts.write'], expectPreviewSha256: shown.previewSha256 });
  assert.equal(res.error, 'preview_stale', JSON.stringify(res));
  assert.equal(count(w.fx.deps, 'SELECT count(*) AS n FROM plugin_manifests'), plugins, 'nothing installed');
  assert.deepEqual(snapshot(w.fx.deps), before);
});

// --- a moved book, a changed input ----------------------------------------------------------------

const PAYMENT = PREVIEW_PAIRS.find((p) => p.commit === 'record_payment');

test('record_payment: another payment on the same invoice between preview and commit refuses, and the ledger does not move', () => {
  const w = world(PAYMENT);
  const shown = preview(w.fx.deps, PAYMENT, w.previewInput);
  const studio = { ...w.fx.deps, actor: 'studio' };
  const docId = w.input.allocations.find((a) => a.documentId !== undefined).documentId;
  const meanwhile = getAction('record_payment').run(studio, {
    workspaceId: w.fx.workspaceId,
    direction: 'incoming',
    date: w.input.date,
    amountMinor: 10000,
    bankAccountId: w.input.bankAccountId,
    allocations: [{ documentId: docId, amountMinor: 10000 }],
    intent: 'post_payment',
    idempotencyKey: 'rp-meanwhile',
  });
  assert.equal(meanwhile.ok, true, JSON.stringify(meanwhile));
  const before = snapshot(w.fx.deps);
  const ledger = entries(w.fx.deps, w.fx.workspaceId);
  const res = getAction('record_payment').run(w.fx.deps, { ...w.input, expectPreviewSha256: shown.previewSha256 });
  assert.equal(res.error, 'preview_stale', JSON.stringify(res));
  assert.equal(entries(w.fx.deps, w.fx.workspaceId), ledger, 'the ledger did not move');
  assert.deepEqual(snapshot(w.fx.deps), before, 'nothing written');
  // Previewed again, the same call goes through.
  const fresh = preview(w.fx.deps, PAYMENT, w.previewInput);
  assert.notEqual(fresh.previewSha256, shown.previewSha256);
});

test('import_opening_balances: other rows than the previewed ones refuse, and no opening position is posted', () => {
  const pair = PREVIEW_PAIRS.find((p) => p.commit === 'import_opening_balances');
  const w = world(pair);
  const shown = preview(w.fx.deps, pair, w.previewInput);
  const rows = [
    { Konto: '1020', Soll: "13'000.00", Haben: '' },
    { Konto: '2800', Soll: '', Haben: "13'000.00" },
  ];
  const before = snapshot(w.fx.deps);
  const res = getAction('import_opening_balances').run(w.fx.deps, { ...w.input, rows, expectPreviewSha256: shown.previewSha256 });
  assert.equal(res.error, 'preview_stale', JSON.stringify(res));
  assert.deepEqual(snapshot(w.fx.deps), before);
  const ok = getAction('import_opening_balances').run(w.fx.deps, { ...w.input, expectPreviewSha256: shown.previewSha256 });
  assert.equal(ok.ok, true, JSON.stringify(ok));
});

test('send_invoice (checked right before the send): a changed email text between preview and send refuses, and nothing is sent', () => {
  const pair = PREVIEW_PAIRS.find((p) => p.commit === 'send_invoice');
  const w = world(pair);
  const shown = preview(w.fx.deps, pair, w.previewInput);
  const studio = { ...w.fx.deps, actor: 'studio' };
  const changed = getAction('dispatch_text_upsert').run(studio, {
    workspaceId: w.fx.workspaceId,
    documentKind: 'invoice',
    locale: 'de-CH',
    subject: 'Ihre Rechnung {{invoice_number}}',
    body: 'Guten Tag\n\nAnbei die Rechnung {{invoice_number}}.\n\nGruss',
  });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  const before = snapshot(w.fx.deps);
  const res = getAction('send_invoice').run(w.fx.deps, { ...w.input, expectPreviewSha256: shown.previewSha256 });
  assert.equal(res.error, 'preview_stale', JSON.stringify(res));
  assert.equal(w.fx.deps.emailRelay.sent.length, 0, 'nothing sent');
  assert.deepEqual(snapshot(w.fx.deps), before);
});

test('a replay under a spent key answers its first outcome, unchecked, after the act moved the book', () => {
  const w = world(PAYMENT);
  const shown = preview(w.fx.deps, PAYMENT, w.previewInput);
  const call = { ...w.input, expectPreviewSha256: shown.previewSha256 };
  const first = getAction('record_payment').run(w.fx.deps, call);
  assert.equal(first.ok, true, JSON.stringify(first));
  const ledger = entries(w.fx.deps, w.fx.workspaceId);
  assert.notEqual(preview(w.fx.deps, PAYMENT, w.previewInput).previewSha256, shown.previewSha256, 'the act moved what the preview shows');
  const replay = getAction('record_payment').run(w.fx.deps, call);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(entries(w.fx.deps, w.fx.workspaceId), ledger, 'the replay posted nothing');
});

// --- the agent: drafted, approved later, both doors, the setting --------------------------------

/** The payment world as the agent sees it over MCP (deps.actor is the agent seat). */
function agentWorld() {
  const w = world(PAYMENT);
  const studio = { ...w.fx.deps, actor: 'studio' };
  return { ...w, agent: w.fx.deps, studio };
}

test('a drafted agent payment whose preview went stale before approval: the approval refuses and nothing posts', () => {
  const w = agentWorld();
  const shown = mcp(w.agent, 'preview_payment', w.previewInput);
  assert.match(shown.previewSha256, /^[0-9a-f]{64}$/);
  assert.equal(shown.previewSha256, preview(w.agent, PAYMENT, w.previewInput).previewSha256, 'the door answers the registry\'s digest');
  const drafted = mcp(w.agent, 'record_payment', { ...w.input, idempotencyKey: 'rp-agent', expectPreviewSha256: shown.previewSha256 });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  const docId = w.input.allocations.find((a) => a.documentId !== undefined).documentId;
  assert.equal(
    getAction('record_payment').run(w.studio, {
      workspaceId: w.fx.workspaceId, direction: 'incoming', date: w.input.date, amountMinor: 10000, bankAccountId: w.input.bankAccountId,
      allocations: [{ documentId: docId, amountMinor: 10000 }], intent: 'post_payment', idempotencyKey: 'rp-meanwhile',
    }).ok,
    true,
  );
  const ledger = entries(w.agent, w.fx.workspaceId);
  const approval = getAction('approve_drafted_action').run(w.studio, { workspaceId: w.fx.workspaceId, actionId: drafted.actionId });
  assert.equal(approval.ok, false, JSON.stringify(approval));
  assert.equal(approval.error, 'preview_stale', JSON.stringify(approval));
  assert.equal(entries(w.agent, w.fx.workspaceId), ledger, 'nothing posted');
  assert.equal(count(w.agent, 'SELECT count(*) AS n FROM agent_action WHERE id = ? AND status = ?', drafted.actionId, 'pending'), 1, 'the Vorschlag stays pending');
});

test('a drafted agent payment whose preview still holds: the approval books it', () => {
  const w = agentWorld();
  const shown = mcp(w.agent, 'preview_payment', w.previewInput);
  const drafted = mcp(w.agent, 'record_payment', { ...w.input, idempotencyKey: 'rp-agent', expectPreviewSha256: shown.previewSha256 });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  const ledger = entries(w.agent, w.fx.workspaceId);
  const approval = getAction('approve_drafted_action').run(w.studio, { workspaceId: w.fx.workspaceId, actionId: drafted.actionId });
  assert.equal(approval.ok, true, JSON.stringify(approval));
  assert.equal(entries(w.agent, w.fx.workspaceId), ledger + 1, 'one entry posted');
});

test('a stale digest refuses the agent before anything is drafted, identically on both doors', () => {
  const w = agentWorld();
  const call = { ...w.input, idempotencyKey: 'rp-agent', expectPreviewSha256: STALE_DIGEST };
  const before = snapshot(w.agent);
  const viaMcp = callTool(w.agent, 'record_payment', call);
  const body = JSON.parse(viaMcp.content[0].text);
  assert.equal(viaMcp.isError, true);
  assert.equal(body.error, 'preview_stale', JSON.stringify(body));
  const viaRest = handleRest('record_payment', call, w.agent);
  assert.deepEqual(viaRest.body, body, 'MCP equals REST');
  assert.equal(count(w.agent, 'SELECT count(*) AS n FROM agent_action'), 0, 'nothing drafted');
  const after = snapshot(w.agent);
  // The doors trace the agent's calls (A35: session, turn, call); nothing else moves.
  for (const trace of ['agent_session', 'agent_turn', 'agent_call']) {
    delete before[trace];
    delete after[trace];
  }
  assert.deepEqual(after, before);
});

test('the setting: off by default, human-only, and on it refuses an agent without a digest but never a person', () => {
  const def = getSettingDef(REQUIRE_PREVIEW_DIGEST_SETTING);
  assert.equal(def.default, 'off');
  assert.equal(def.humanOnly, true);
  assert.equal(def.owningCapability, 'manage_agent_dial');

  const w = agentWorld();
  const ws = w.fx.workspaceId;
  // Off: the agent may leave the digest out (its call drafts as before).
  const loose = mcp(w.agent, 'record_payment', { ...w.input, idempotencyKey: 'rp-off' });
  assert.equal(loose.drafted, true, JSON.stringify(loose));

  // The agent cannot turn it on for itself.
  const own = mcp(w.agent, 'settings_set', { workspaceId: ws, key: REQUIRE_PREVIEW_DIGEST_SETTING, value: 'on', reason: 'probe', idempotencyKey: 'pd-agent' });
  assert.ok(own.ok === false || own.drafted === true, JSON.stringify(own));
  assert.equal(mcp(w.studio, 'settings_get', { workspaceId: ws, key: REQUIRE_PREVIEW_DIGEST_SETTING }).setting.value, 'off');

  // A person turns it on.
  const set = getAction('settings_set').run(w.studio, { workspaceId: ws, key: REQUIRE_PREVIEW_DIGEST_SETTING, value: 'on', reason: 'only what I saw', idempotencyKey: 'pd-on' });
  assert.equal(set.ok, true, JSON.stringify(set));

  const drafts = count(w.agent, 'SELECT count(*) AS n FROM agent_action');
  const call = { ...w.input, idempotencyKey: 'rp-on' };
  const viaMcp = mcp(w.agent, 'record_payment', call);
  assert.deepEqual([viaMcp.error, viaMcp.field, viaMcp.reason], ['invalid_input', 'expectPreviewSha256', 'preview_digest_required'], JSON.stringify(viaMcp));
  assert.deepEqual(handleRest('record_payment', call, w.agent).body, viaMcp, 'MCP equals REST');
  assert.equal(count(w.agent, 'SELECT count(*) AS n FROM agent_action'), drafts, 'nothing drafted');
  // Run directly as the agent seat (a dial at auto runs `run`): refused too.
  assert.equal(getAction('record_payment').run(w.agent, call).reason, 'preview_digest_required');

  // With the digest the agent goes on.
  const shown = mcp(w.agent, 'preview_payment', w.previewInput);
  const withDigest = mcp(w.agent, 'record_payment', { ...call, expectPreviewSha256: shown.previewSha256 });
  assert.equal(withDigest.drafted, true, JSON.stringify(withDigest));

  // A person without a digest is never affected.
  const person = getAction('record_payment').run(w.studio, { ...w.input, idempotencyKey: 'rp-person' });
  assert.equal(person.ok, true, JSON.stringify(person));
});

test('a fresh workspace reads the setting off', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const res = mcp({ ...deps, actor: 'studio' }, 'settings_get', { workspaceId, key: REQUIRE_PREVIEW_DIGEST_SETTING });
  assert.equal(res.setting.value, 'off', JSON.stringify(res));
  assert.equal(res.setting.overridden, false);
  deps.store.close();
});

test('the check sits in the commit\'s own dispatch: a check that does not run fails this suite (mutation probe)', () => {
  // Removing the hook must turn a stale digest into a booking: proof the stale tests above are not vacuous.
  const w = world(PAYMENT);
  const action = getAction('record_payment');
  const hook = action.aroundCommit;
  assert.equal(typeof hook, 'function');
  try {
    action.aroundCommit = undefined;
    const res = action.run(w.fx.deps, { ...w.input, expectPreviewSha256: STALE_DIGEST });
    assert.equal(res.ok, true, 'without the hook the stale digest is ignored');
  } finally {
    action.aroundCommit = hook;
  }
});

test('explain_permission predicts the required digest when the owner turned it on (R13)', async () => {
  const { callTool } = await import('../../dist/api/mcp.js');
  const { freshDeps, mintWorkspace } = await import('./support.mjs');
  const { getAction } = await import('../../dist/api/registry.js');
  const ask = (deps, workspaceId, input) => JSON.parse(/** @type {any} */ (callTool(deps, 'explain_permission', { workspaceId, verb: 'record_payment', input })).content[0].text);
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  assert.notEqual(ask(deps, workspaceId, { idempotencyKey: 'xp-p' }).reason, 'preview_digest_required', 'off by default');
  assert.equal(/** @type {any} */ (getAction('settings_set')).run({ ...deps, actor: 'studio' }, { workspaceId, key: 'agent.require_preview_digest', value: 'on', reason: 'probe', idempotencyKey: 'xp-pd' }).ok, true);
  const asked = ask(deps, workspaceId, { idempotencyKey: 'xp-p' });
  assert.deepEqual([asked.verdict, asked.reason, asked.preview], ['refuse', 'preview_digest_required', 'preview_payment']);
  assert.notEqual(ask(deps, workspaceId, { idempotencyKey: 'xp-p', expectPreviewSha256: 'x'.repeat(64) }).reason, 'preview_digest_required');
  deps.store.close();
});
