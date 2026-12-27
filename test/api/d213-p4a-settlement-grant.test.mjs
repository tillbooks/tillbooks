// @ts-nocheck
/**
 * D213 phase P4a: R3 of the MCP-first audit (the D196 grant covers settlement, the agent reviews the feed) and the
 * settlement half of R9 (`resolve_settlement_event` and `set_settlement_source` with a reference are drafted).
 *
 * Written for a NON-AUTHOR critic: every test names the invariant it holds and counts the rows that prove it, never
 * a returned `ok` alone. The guards each test bites on are named in [GUARD ...] so a mutation can be aimed at them:
 *
 *  - [GUARD families]      `grantExclusionFor` reads `agent.decide_proposals_families` (`family_not_granted`).
 *  - [GUARD digest]        `GRANT_DIGEST_REQUIRED`: a pull or import without `expectReviewSha256` (`no_review_digest`).
 *  - [GUARD person-field]  `GRANT_PERSON_FIELDS`: an import carrying an edge-day answer (`person_decides_field`).
 *  - [GUARD fail-closed]   `grantFamiliesInForce`: a widening stored by a governed seat counts for nothing.
 *  - [GUARD in-tx]         the act's own transaction re-reads the grant's reach (`draftedActions.ts`).
 *  - [GUARD replay-lift]   `decisionReplayCovers` in `decisionGrant.ts`: only the grant's or the owner's word's
 *                          replay of that very Vorschlag passes `person_decides`.
 *  - [GUARD feed-setting]  `agent.review_settlement_feed` in `review.ts`.
 *  - [GUARD draft-mode]    `prepareSetSource(..., 'draft')` and the input-keyed dial rule of `set_settlement_source`.
 *  - [GUARD template-person-only] `DECISION_PERSON_ONLY_TOOLS`: the grant and the owner's word refuse a booking template
 *    (the P4a re-cut after three critic FAILs on replaying a whole-record replace); its pin stays.
 *  - [GUARD resolve-exec]  `resolveSettlementEvent` refuses a governed seat that RUNS it.
 *
 * SYNTHETIC BY CONSTRUCTION: the platform "Kurswerk", the processor "Zahlfix", every token, id, name and amount is
 * invented here. The feed and every secret source are in-memory fakes; nothing real is reached.
 */

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { approveDraftedAction } from '../../dist/core/agent/draftedActions.js';
import { grantExclusionFor, grantFamiliesInForce, decisionReplayCovers, ownerWordExclusionFor, ownerWordExcludedFamilies } from '../../dist/core/agent/decisionGrant.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { ok } from '../../dist/core/result.js';
import { withApproving } from '../../dist/core/agent/approving.js';
import { pullSettlement } from '../../dist/core/settlement/index.js';
import { assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, templateKinds, must, refused, SYSTEM, PROCESSOR } from '../settlement/support.mjs';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';

afterEach(assertClaimInvariantHolds);

const NOW = '2026-10-05T08:00:00.000Z';
const BASE = 'https://kurswerk.example';
// Placeholder tokens of the feed alphabet; none of them is a real credential.
const TOKEN = 'kw_p4a_token_0123456789abcdef';
const VAULT_TOKEN = 'kw_p4a_vault_fedcba9876543210';
const VAULT_REF = 'op://Privat/Kurswerk/token';
const SUPPORT_DIR = mkdtempSync(join(tmpdir(), 'till-p4a-'));
const Q3 = { from: '2026-07-01', to: '2026-09-30' };
// A second invented source with no template yet (the re-cut: no template rides the grant or the owner's word).
const NEW_SYSTEM = 'Kurswerk Laden';

const ev = (id, kind, day, amount, net, vat, refs = {}) => ({
  id,
  kind,
  day,
  currency: 'CHF',
  amount,
  net,
  vat: vat === null ? null : { amount: vat, code: 'PRODUCER-CODE', rate: 8.1 },
  refs,
});
const docOf = (events, extra = {}) => ({ schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF', generatedAt: '2026-10-05T06:00:00.000Z', events, ...extra });
const SALE = ev('kw:sale:4101', 'sale', '2026-07-14', '54.05', '50.00', '4.05', { chargeId: 'ch_p4a_4101', counterpartyEmail: 'ida.erfunden@kurswerk.example' });
const FEE = ev('zf_fee_4101', 'processing_fee', '2026-07-14', '-1.08', '-1.00', '-0.08', { chargeId: 'ch_p4a_4101' });
const JULY = [SALE, FEE];
// A file of October (Q4) for the import, apart from the feed's July.
const OCT_SALE = ev('kw:sale:4201', 'sale', '2026-10-02', '108.10', '100.00', '8.10', { chargeId: 'ch_p4a_4201' });
const OCTOBER = [OCT_SALE];
const Q4 = { from: '2026-10-01', to: '2026-12-31' };

/** A settlement world with an in-memory feed host: tokens in a Map, every fetch recorded, a fake 1Password. */
function p4World(opts = {}) {
  const t = settlementWorld(opts);
  const tokens = new Map();
  const box = { doc: docOf(JULY), calls: [] };
  const port = {
    secretStore: 'memory',
    storeToken: (ref, token) => (tokens.set(ref, token), { ok: true }),
    deleteToken: (ref) => (tokens.delete(ref), { ok: true }),
    hasToken: (ref) => tokens.has(ref),
    secretSources: {
      keychain: { read: (service, account) => (service === 'till-settlement-feed' ? tokens.get(account) ?? null : null) },
      op: { read: (ref) => (ref === VAULT_REF ? VAULT_TOKEN : null) },
      env: { get: () => undefined },
      dotenv: { readFile: () => null },
    },
    fetchFeed(req) {
      box.calls.push({ url: req.url });
      const token = req.token ?? tokens.get(req.tokenRef);
      if (token === undefined) return { kind: 'no_token' };
      if (token !== TOKEN && token !== VAULT_TOKEN) return { kind: 'response', status: 401, body: '{}' };
      return { kind: 'response', status: 200, body: JSON.stringify(box.doc) };
    },
  };
  const clock = fixedClock(NOW);
  const deps = { store: t.store, clock, ids: t.ids, settlementFeed: port, supportDir: SUPPORT_DIR };
  const w = { ...t, tokens, box, port, clock, studio: { ...deps, actor: 'studio' }, agent: { ...deps, actor: 'agent' }, ws: t.workspaceId };
  // The owner's booking template, saved by a person.
  must(rest(w.studio, 'set_settlement_template', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, clearingAccountId: t.acc('1095'), kinds: templateKinds(t), idempotencyKey: 'p4a-tpl' }));
  return w;
}

const rest = (deps, name, input) => handleRest(name, input, deps).body;
const mcp = (deps, name, input) => JSON.parse(callTool(deps, name, input).content[0].text);
const count = (w, table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.ws).n;
const rowOf = (w, id) => w.store.db.prepare('SELECT status, actor, resolved_by, history_json, payload_json FROM agent_action WHERE workspace_id = ? AND id = ?').get(w.ws, id);
const historyOf = (w, id) => JSON.parse(rowOf(w, id).history_json ?? '[]');

let n = 0;
function setting(w, key, value) {
  n += 1;
  return must(rest(w.studio, 'settings_set', { workspaceId: w.ws, key, value, reason: 'P4a Testfall', idempotencyKey: `p4a-set-${n}` }), `${key}=${value}`);
}
const grantDecide = (w) => setting(w, 'agent.decide_proposals', 'decide');
const dial = (w, level) => {
  n += 1;
  return must(rest(w.studio, 'set_agent_dial', { workspaceId: w.ws, capability: 'post', level, idempotencyKey: `p4a-dial-${n}` }), `post=${level}`);
};
const openSettlement = (w) => setting(w, 'agent.decide_proposals_families', 'bank,settlement');
const openFiles = (w) => setting(w, 'agent.grant_imports_agent_files', 'on');
const closeFiles = (w) => setting(w, 'agent.grant_imports_agent_files', 'off');
/** The agent's Vorschlag of a NEW template, for the source with none yet. */
const newTemplate = (w, key, door = rest) =>
  drafted(door(w.agent, 'set_settlement_template', { workspaceId: w.ws, system: NEW_SYSTEM, processor: PROCESSOR, clearingAccountId: w.acc('1095'), kinds: templateKinds(w), idempotencyKey: key }));

/** A person saves the source with a literal token (stored in the fake Keychain under a minted locator). */
function personSource(w, extra = {}) {
  return must(rest(w.studio, 'set_settlement_source', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, baseUrl: BASE, fromDate: '2026-07-01', feedToken: TOKEN, idempotencyKey: `p4a-src-${Math.random()}`, ...extra }));
}

function drafted(res) {
  assert.equal(res.drafted, true, JSON.stringify(res));
  return res.actionId;
}

/** Every text cell of every table: where the needle sits, or null. */
function bookContains(store, needle) {
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  for (const { name } of tables) {
    const cols = store.db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name);
    for (const col of cols) {
      const hit = store.db.prepare(`SELECT 1 FROM "${name}" WHERE CAST("${col}" AS TEXT) LIKE ? LIMIT 1`).get(`%${needle}%`);
      if (hit !== undefined) return `${name}.${col}`;
    }
  }
  return null;
}

/** The three settlement Vorschläge the R3 grant covers (after the P4a re-cut), each drafted with what it needs. */
function draftThree(w) {
  personSource(w);
  const reviewed = must(rest(w.agent, 'settlement_review', { workspaceId: w.ws, ...Q3 }));
  const fileReview = must(rest(w.agent, 'settlement_review', { workspaceId: w.ws, settlement: docOf(OCTOBER), ...Q4 }));
  return {
    pull: drafted(rest(w.agent, 'pull_settlement', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, ...Q3, expectReviewSha256: reviewed.reviewSha256, idempotencyKey: 'p4a-a-pull' })),
    importFile: drafted(rest(w.agent, 'import_settlement', { workspaceId: w.ws, settlement: docOf(OCTOBER), expectReviewSha256: fileReview.reviewSha256, idempotencyKey: 'p4a-a-imp' })),
    ignored: drafted(rest(w.agent, 'set_settlement_event_ignored', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, eventId: 'kw:sale:9999', ignored: true, idempotencyKey: 'p4a-a-ign' })),
  };
}

// ================================================================================================
// 1. R3: the grant reaches the three settlement verbs ONLY with `settlement` in the families
// ================================================================================================

test('[GUARD families] under the default families (bank) the grant refuses each settlement Vorschlag family_not_granted, naming the setting; nothing is written', () => {
  const w = p4World();
  const ids = draftThree(w);
  grantDecide(w);
  const before = { events: count(w, 'settlement_event'), entries: count(w, 'journal_entry'), inclusions: count(w, 'settlement_event_inclusion') };
  for (const [what, id] of Object.entries(ids)) {
    const r = rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: id });
    assert.equal(r.error, 'permission_denied', `${what}: ${JSON.stringify(r)}`);
    assert.equal(r.reason, 'outside_grant', what);
    assert.equal(r.grantExclusion, 'family_not_granted', what);
    assert.equal(r.grantFamily, 'settlement', what);
    assert.equal(r.ownerCanGrant.setting, 'agent.decide_proposals_families', what);
    assert.equal(rowOf(w, id).status, 'pending', `${what} stays pending`);
  }
  assert.deepEqual(
    { events: count(w, 'settlement_event'), entries: count(w, 'journal_entry'), inclusions: count(w, 'settlement_event_inclusion') },
    before,
    'no row of any of the three acts was written',
  );
});

test('[GUARD families] with settlement in the families the agent approves each of the three; each act runs once, as the agent, recorded under the grant', () => {
  const w = p4World();
  const ids = draftThree(w);
  grantDecide(w);
  openSettlement(w);
  openFiles(w);
  // The pull and the import pin the answers they book by (vorschlag_stale otherwise), so they run before the ignore.
  for (const what of ['pull', 'importFile', 'ignored']) {
    const id = ids[what];
    const r = rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: id });
    assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
    assert.equal(rowOf(w, id).status, 'executed', what);
    assert.equal(rowOf(w, id).resolved_by, 'agent', what);
    const under = historyOf(w, id).filter((h) => h.event === 'decided_under_grant');
    assert.equal(under.length, 1, `${what}: one decided_under_grant entry`);
    assert.equal(under[0].grantedBy, 'studio', `${what}: the grant names its grantor`);
  }
  // The pull booked the reviewed July (sale and fee), the import the October file (one sale).
  assert.equal(count(w, 'settlement_pull'), 1, 'one pull logged');
  const events = w.store.db.prepare('SELECT event_id FROM settlement_event WHERE workspace_id = ? ORDER BY event_id').all(w.ws).map((r) => r.event_id);
  assert.deepEqual(events, [OCT_SALE.id, SALE.id, FEE.id].sort(), 'each reviewed event booked exactly once');
  const inclusion = w.store.db.prepare('SELECT state, actor FROM settlement_event_inclusion WHERE workspace_id = ?').all(w.ws);
  assert.deepEqual(inclusion, [{ state: 'ignored', actor: 'agent' }], 'the ignore is the agent\'s, under the grant');
  // Approve twice: the stored result replays, nothing runs again.
  const entries = count(w, 'journal_entry');
  for (const id of Object.values(ids)) assert.equal(rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: id }).ok, true);
  assert.equal(count(w, 'journal_entry'), entries, 'idempotent on rows');
});

test('the same holds on the MCP door: the approval is refused under bank, runs under bank,settlement', () => {
  const w = p4World();
  const id = drafted(mcp(w.agent, 'set_settlement_event_ignored', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, eventId: 'kw:sale:9994', ignored: true, idempotencyKey: 'p4a-mcp-ign' }));
  grantDecide(w);
  assert.equal(mcp(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: id }).grantExclusion, 'family_not_granted');
  openSettlement(w);
  assert.equal(mcp(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: id }).ok, true);
  assert.equal(rowOf(w, id).status, 'executed');
});

test('the families setting is a person\'s: the agent only proposes it; a value outside the families is refused', () => {
  const w = p4World();
  const proposed = rest(w.agent, 'settings_set', { workspaceId: w.ws, key: 'agent.decide_proposals_families', value: 'bank,settlement', reason: 'bitte', idempotencyKey: 'p4a-ag-fam' });
  assert.equal(proposed.drafted, true, JSON.stringify(proposed));
  assert.equal(proposed.reason, 'person_only');
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ? AND key = 'agent.decide_proposals_families'").get(w.ws).n, 0, 'not applied');
  for (const bad of ['bank,bank', 'stock', 'none,bank']) {
    const r = rest(w.studio, 'settings_set', { workspaceId: w.ws, key: 'agent.decide_proposals_families', value: bad, reason: 'x', idempotencyKey: `p4a-bad-${bad}` });
    assert.equal(r.ok, false, `${bad}: ${JSON.stringify(r)}`);
  }
  // The empty list names no family, as `none` does: it narrows, and is no missing field.
  setting(w, 'agent.decide_proposals_families', '');
  assert.equal(grantFamiliesInForce(makeContext(w.store, { workspaceId: w.ws, actor: 'agent', clock: w.clock, ids: w.ids })).size, 0);
  // `none` narrows the grant to nothing: even a bank decision then waits (rejecting is not affected).
  setting(w, 'agent.decide_proposals_families', 'none');
  const ctx = makeContext(w.store, { workspaceId: w.ws, actor: 'agent', clock: w.clock, ids: w.ids });
  assert.equal(grantFamiliesInForce(ctx).size, 0);
  assert.equal(grantExclusionFor('approve', { actor: 'agent', action_tool: 'ignore_bank_line', dial_capability: 'post', payload_json: '{"bankTxnId":"x"}' }, ctx), 'family_not_granted');
});

test('[GUARD fail-closed] a widening the book says a governed seat stored, or nobody, grants nothing beyond the default', () => {
  const w = p4World();
  const id = drafted(rest(w.agent, 'set_settlement_event_ignored', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, eventId: 'kw:sale:9993', ignored: true, idempotencyKey: 'p4a-fc-ign' }));
  grantDecide(w);
  openSettlement(w);
  // No path lets a governed seat write it; a restored or hand-edited row might say so anyway.
  w.store.db.prepare("UPDATE workspace_setting SET updated_by = 'agent' WHERE workspace_id = ? AND key = 'agent.decide_proposals_families'").run(w.ws);
  const r = rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: id });
  assert.equal(r.grantExclusion, 'family_not_granted', JSON.stringify(r));
  assert.equal(rowOf(w, id).status, 'pending');
  // A stored NARROWING counts whoever is named: bank alone stays bank.
  w.store.db.prepare("UPDATE workspace_setting SET value_json = '\"none\"' WHERE workspace_id = ? AND key = 'agent.decide_proposals_families'").run(w.ws);
  const ctx = makeContext(w.store, { workspaceId: w.ws, actor: 'agent', clock: w.clock, ids: w.ids });
  assert.equal(grantFamiliesInForce(ctx).size, 0, 'a narrowing by anyone narrows');
});

// ================================================================================================
// 2. R3: a pull or import is approved only with the review's digest, and books what the review showed
// ================================================================================================

test('[GUARD digest] a pull or an import Vorschlag without expectReviewSha256 is refused no_review_digest; nothing books', () => {
  const w = p4World();
  personSource(w);
  grantDecide(w);
  openSettlement(w);
  openFiles(w);
  const pull = drafted(rest(w.agent, 'pull_settlement', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, ...Q3, idempotencyKey: 'p4a-nd-pull' }));
  const imp = drafted(rest(w.agent, 'import_settlement', { workspaceId: w.ws, settlement: docOf(OCTOBER), idempotencyKey: 'p4a-nd-imp' }));
  const fetchedBefore = w.box.calls.length;
  for (const id of [pull, imp]) {
    const r = rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: id });
    assert.equal(r.grantExclusion, 'no_review_digest', JSON.stringify(r));
    assert.equal(r.field, 'expectReviewSha256');
    assert.equal(rowOf(w, id).status, 'pending');
  }
  assert.equal(count(w, 'settlement_event'), 0, 'nothing booked');
  assert.equal(count(w, 'settlement_pull'), 0, 'no pull logged');
  assert.equal(w.box.calls.length, fetchedBefore, 'the refusal fetched nothing');
  // A person may still approve them: the digest rule binds the grant only.
  assert.equal(rest(w.studio, 'approve_drafted_action', { workspaceId: w.ws, actionId: imp }).ok, true);
  assert.equal(count(w, 'settlement_event'), 1);
});

test('[GUARD digest] a stale review refuses review_stale under the grant and books nothing; a fresh review books exactly what it showed', () => {
  const w = p4World();
  personSource(w);
  grantDecide(w);
  openSettlement(w);
  const seen = must(rest(w.agent, 'settlement_review', { workspaceId: w.ws, ...Q3 }));
  const id = drafted(rest(w.agent, 'pull_settlement', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, ...Q3, expectReviewSha256: seen.reviewSha256, idempotencyKey: 'p4a-st-pull' }));
  // The producer answers another event after the review.
  w.box.doc = docOf([...JULY, ev('kw:sale:4102', 'sale', '2026-09-01', '54.05', '50.00', '4.05', {})], { generatedAt: '2026-10-05T07:00:00.000Z' });
  const stale = rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: id });
  assert.equal(stale.ok, false, JSON.stringify(stale));
  assert.equal(stale.error, 'review_stale', JSON.stringify(stale));
  assert.equal(count(w, 'settlement_event'), 0, 'a stale pull books nothing');
  assert.equal(count(w, 'settlement_pull'), 0, 'and logs nothing');
  assert.equal(count(w, 'journal_entry'), 0);
  assert.equal(rowOf(w, id).status, 'pending', 'the Vorschlag stays for a person or a fresh review');
  // The feed answers what was reviewed again: the same Vorschlag books it.
  w.box.doc = docOf(JULY, { generatedAt: '2026-10-05T07:30:00.000Z' });
  const ran = rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: id });
  assert.equal(ran.ok, true, JSON.stringify(ran));
  assert.equal(ran.result.import.booked, 2);
  assert.equal(count(w, 'settlement_event'), 2);
});

test('[GUARD person-field] an import carrying an edge-day answer is never approved under the grant', () => {
  const w = p4World();
  const ctx = makeContext(w.store, { workspaceId: w.ws, actor: 'agent', clock: w.clock, ids: w.ids });
  grantDecide(w);
  openSettlement(w);
  openFiles(w);
  const row = (payload) => ({ actor: 'agent', action_tool: 'import_settlement', dial_capability: 'post', payload_json: JSON.stringify({ expectReviewSha256: 'a'.repeat(64), settlement: {}, ...payload }) });
  assert.equal(grantExclusionFor('approve', row({}), ctx), null);
  assert.equal(grantExclusionFor('approve', row({ confirmEdgeDays: [] }), ctx), null, 'an empty answer is no answer');
  assert.equal(grantExclusionFor('approve', row({ confirmEdgeDays: ['2026-10-02'] }), ctx), 'person_decides_field');
  assert.equal(grantExclusionFor('approve', row({ fileDays: { first: '2026-10-01', last: '2026-10-31' } }), ctx), 'person_decides_field');
  assert.equal(grantExclusionFor('approve', row({ expectReviewSha256: '' }), ctx), 'no_review_digest');
  // Rejecting stays open for every agent Vorschlag (only TILL's own offers are spared).
  assert.equal(grantExclusionFor('reject', row({}), null), null);
});

// Two invokers: the registry's door (its dispatch turns the in-transaction throw into a refusal, which the approval
// reads as a lapsed grant) and the engine function itself (the throw reaches the approval, which answers it).
for (const door of ['registry', 'engine']) {
test(`[GUARD in-tx] closing the settlement family while the agent's approval runs rolls the act back; the row stays pending (${door} invoker)`, () => {
  // A FILE-backed book, so a second connection (the other process, a person in the Studio) can commit the change.
  const dir = mkdtempSync(join(tmpdir(), 'till-p4a-tx-'));
  const location = join(dir, 'book.db');
  const w = p4World({ location });
  personSource(w);
  const seen = must(rest(w.agent, 'settlement_review', { workspaceId: w.ws, ...Q3 }));
  const id = drafted(rest(w.agent, 'pull_settlement', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, ...Q3, expectReviewSha256: seen.reviewSha256, idempotencyKey: 'p4a-tx-pull' }));
  grantDecide(w);
  openSettlement(w);
  const ctx = makeContext(w.store, { workspaceId: w.ws, actor: 'agent', clock: w.clock, ids: w.ids });
  const other = new Database(location);
  registerAccessGate(other); // a raw connection to a store file: the access triggers call it
  let closed = 0;
  const invoke = (tool, payload, actor) => {
    // The other process closes the family after the approval's checks and before the act opens its transaction.
    closed += other.prepare("UPDATE workspace_setting SET value_json = '\"bank\"' WHERE workspace_id = ? AND key = 'agent.decide_proposals_families'").run(w.ws).changes;
    if (door === 'registry') return getAction(tool).run({ ...w.agent, actor }, payload);
    return pullSettlement(makeContext(w.store, { workspaceId: w.ws, actor, clock: w.clock, ids: w.ids, settlementFeed: w.port }), payload);
  };
  const r = approveDraftedAction(ctx, invoke, { actionId: id });
  other.close();
  assert.equal(closed, 1, 'the family closed during the replay');
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, 'permission_denied', JSON.stringify(r));
  assert.equal(r.reason, 'grant_revoked', JSON.stringify(r));
  assert.equal(count(w, 'settlement_event'), 0, 'the pull booked nothing');
  assert.equal(count(w, 'settlement_pull'), 0, 'and logged nothing');
  const row = w.store.db.prepare('SELECT status, committed_at, history_json FROM agent_action WHERE workspace_id = ? AND id = ?').get(w.ws, id);
  assert.equal(row.status, 'pending', 'the Vorschlag waits for a person');
  assert.equal(row.committed_at, null, 'no commit mark survived');
  assert.deepEqual(JSON.parse(row.history_json ?? '[]'), [], 'no decided_under_grant entry');
  w.store.close();
  rmSync(dir, { recursive: true, force: true });
});
}

test('[GUARD replay-lift] decisionReplayCovers holds only inside the owner\'s decision on that very pending Vorschlag', () => {
  const w = p4World();
  const call = { system: SYSTEM, processor: PROCESSOR, eventId: 'kw:sale:9996', ignored: true };
  const id = drafted(rest(w.agent, 'set_settlement_event_ignored', { workspaceId: w.ws, ...call, idempotencyKey: 'p4a-rc' }));
  grantDecide(w);
  const agentCtx = makeContext(w.store, { workspaceId: w.ws, actor: 'agent', clock: w.clock, ids: w.ids });
  const personCtx = makeContext(w.store, { workspaceId: w.ws, actor: 'studio', clock: w.clock, ids: w.ids });
  const verb = 'set_settlement_event_ignored';
  const under = (kind, c = call, ctx = agentCtx, v = verb) => withApproving(id, () => decisionReplayCovers(ctx, v, c), kind);
  // The family closed (the default): the row the grant replays is not covered, so nothing is lifted.
  assert.equal(under('grant'), false, 'the default families do not cover it');
  openSettlement(w);
  assert.equal(under('grant'), true, 'the grant\'s replay of a covered row');
  assert.equal(decisionReplayCovers(agentCtx, verb, call), false, 'outside any replay');
  assert.equal(under(null), false, 'a person\'s click marks no authority');
  assert.equal(under('owner_word'), false, 'the owner\'s word while its setting is off');
  assert.equal(under('grant', call, agentCtx, 'resolve_settlement_event'), false, 'another verb');
  assert.equal(under('grant', call, personCtx), false, 'not an agent seat');
  // LOW 4: the call must name the Vorschlag's own record.
  assert.equal(under('grant', { ...call, eventId: 'kw:sale:9995' }), false, 'another event');
  assert.equal(under('grant', { ...call, processor: 'Anderer' }), false, 'another processor');
  assert.equal(under('grant', { ...call, system: '  KURSWERK ' }), true, 'the same source, spelled as the verbs normalise it');
  // M8c: only a PENDING Vorschlag.
  w.store.db.prepare("UPDATE agent_action SET status = 'rejected' WHERE workspace_id = ? AND id = ?").run(w.ws, id);
  assert.equal(under('grant'), false, 'a rejected Vorschlag lifts nothing');
  w.store.db.prepare("UPDATE agent_action SET status = 'pending' WHERE workspace_id = ? AND id = ?").run(w.ws, id);
  // The owner's word: live setting, and its family exclusions apply.
  setting(w, 'agent.approve_on_owner_word', 'on');
  assert.equal(under('owner_word'), true, 'the owner\'s word on this Vorschlag');
  setting(w, 'agent.owner_word_excluded', 'vat-file,plugin-install,share,post');
  assert.equal(under('owner_word'), false, 'a family the owner\'s word excludes');
  setting(w, 'agent.decide_proposals', 'reject');
  assert.equal(under('grant'), false, 'a reject-only grant lifts nothing');
});

// ================================================================================================
// 3. R3: the agent reviews the FEED; it sees the review and the digest, never the token
// ================================================================================================

test('[GUARD feed-setting] the agent reviews the feed on both doors: a review and its digest, and no table, trace or answer holds the token', () => {
  const w = p4World();
  personSource(w);
  const viaRest = must(rest(w.agent, 'settlement_review', { workspaceId: w.ws, ...Q3 }));
  const viaMcp = mcp(w.agent, 'settlement_review', { workspaceId: w.ws, ...Q3 });
  for (const r of [viaRest, viaMcp]) {
    assert.equal(r.mode, 'feed');
    assert.match(r.reviewSha256, /^[0-9a-f]{64}$/);
    assert.equal(r.toBook, 2);
    assert.equal(r.rows.find((x) => x.eventId === SALE.id).counterparty.email, null, 'the payer stays masked for the agent');
    const text = JSON.stringify(r);
    assert.equal(text.includes(TOKEN), false, 'the answer never carries the token');
    assert.equal(text.includes(BASE), false, 'nor the feed address');
  }
  assert.equal(viaMcp.reviewSha256, viaRest.reviewSha256, 'one review, one digest');
  assert.equal(w.box.calls.length, 2, 'TILL fetched the feed for each review');
  assert.equal(bookContains(w.store, TOKEN), null, 'no table holds the token: not the trace, not a memo');
  const traced = w.store.db.prepare("SELECT COUNT(*) AS n FROM agent_call WHERE workspace_id = ? AND verb = 'settlement_review'").get(w.ws).n;
  assert.ok(traced >= 2, 'the reviews were traced');
  assert.equal(count(w, 'settlement_event'), 0, 'a review books nothing');
  // Off: only a person reviews the feed, and the agent spends no token.
  setting(w, 'agent.review_settlement_feed', 'off');
  const off = rest(w.agent, 'settlement_review', { workspaceId: w.ws, ...Q3 });
  assert.equal(off.error, 'feed_review_person_only', JSON.stringify(off));
  assert.equal(off.setting, 'agent.review_settlement_feed');
  assert.equal(w.box.calls.length, 2, 'nothing was fetched');
  // A file the agent is given is still reviewed with the setting off.
  assert.equal(rest(w.agent, 'settlement_review', { workspaceId: w.ws, settlement: docOf(OCTOBER) }).mode, 'file');
});

test('the agent\'s feed review resolves a vault reference in memory only, and keeps the R2 address binding', () => {
  const w = p4World();
  // A person saves the source with the owner's 1Password reference.
  must(rest(w.studio, 'set_settlement_source', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, baseUrl: BASE, fromDate: '2026-07-01', feedTokenRef: VAULT_REF, idempotencyKey: 'p4a-vault' }));
  const r = must(rest(w.agent, 'settlement_review', { workspaceId: w.ws, ...Q3 }));
  assert.equal(r.mode, 'feed');
  assert.equal(JSON.stringify(r).includes(VAULT_TOKEN), false);
  assert.equal(JSON.stringify(r).includes('op://'), false, 'the review does not echo the reference');
  assert.equal(bookContains(w.store, VAULT_TOKEN), null, 'the resolved value is in no table');
  // The binding: a source whose stored address no longer is the one the reference was saved for is never fetched,
  // for the agent exactly as for the pull.
  w.store.db.prepare('UPDATE settlement_source SET base_url = ? WHERE workspace_id = ?').run('https://anderswo.example', w.ws);
  const calls = w.box.calls.length;
  const moved = rest(w.agent, 'settlement_review', { workspaceId: w.ws, ...Q3 });
  assert.equal(moved.error, 'token_address_mismatch', JSON.stringify(moved));
  assert.equal(w.box.calls.length, calls, 'no token left TILL');
});

// ================================================================================================
// 4. R3: the include-or-ignore answer passes only on the grant's replay
// ================================================================================================

test('[GUARD replay-lift] set_settlement_event_ignored runs for the agent only as the replay of the owner\'s decision: the grant or the owner\'s word', () => {
  const w = p4World();
  // The dial at auto: the agent's own call still refuses person_decides, and writes nothing.
  dial(w, 'auto');
  const direct = rest(w.agent, 'set_settlement_event_ignored', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, eventId: 'kw:sale:9998', ignored: true, idempotencyKey: 'p4a-ign-auto' });
  assert.equal(direct.error, 'person_decides', JSON.stringify(direct));
  assert.equal(count(w, 'settlement_event_inclusion'), 0);
  dial(w, 'ask');
  const byWord = drafted(rest(w.agent, 'set_settlement_event_ignored', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, eventId: 'kw:sale:9998', ignored: true, idempotencyKey: 'p4a-ign-word' }));
  // The owner's word (no grant at all): the replay of that very Vorschlag runs (critic MEDIUM 3).
  setting(w, 'agent.approve_on_owner_word', 'on');
  const onWord = rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: byWord, ownerWord: { quote: 'Ja, ignoriere das Ereignis kw:sale:9998.', saidAt: NOW } });
  assert.equal(onWord.ok, true, JSON.stringify(onWord));
  assert.equal(rowOf(w, byWord).status, 'executed');
  assert.equal(historyOf(w, byWord).filter((h) => h.event === 'decided_on_owner_word').length, 1);
  // The standing grant, with the settlement family opened (drafted now: an answer written after a proposal makes it
  // stale, the A42 pin).
  const byGrant = drafted(rest(w.agent, 'set_settlement_event_ignored', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, eventId: 'kw:sale:9997', ignored: true, idempotencyKey: 'p4a-ign-grant' }));
  grantDecide(w);
  openSettlement(w);
  const granted = rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: byGrant });
  assert.equal(granted.ok, true, JSON.stringify(granted));
  assert.equal(rowOf(w, byGrant).status, 'executed');
  assert.deepEqual(w.store.db.prepare('SELECT event_id, actor FROM settlement_event_inclusion WHERE workspace_id = ? ORDER BY event_id').all(w.ws), [
    { event_id: 'kw:sale:9997', actor: 'agent' },
    { event_id: 'kw:sale:9998', actor: 'agent' },
  ]);
  // After the replays the marks are gone: the agent's own call at auto is refused again.
  dial(w, 'auto');
  assert.equal(rest(w.agent, 'set_settlement_event_ignored', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, eventId: 'kw:sale:9996', ignored: true, idempotencyKey: 'p4a-ign-after' }).error, 'person_decides');
  assert.equal(count(w, 'settlement_event_inclusion'), 2);
});

// ================================================================================================
// 5. R9: resolve_settlement_event and set_settlement_source with a reference are drafted
// ================================================================================================

test('[GUARD resolve-exec] resolve_settlement_event drafts at ask on both doors; a person\'s approval runs it; the agent never runs it', () => {
  const w = p4World();
  personSource(w);
  // A person's pull makes the events observed (the verb refuses an event TILL never saw).
  must(rest(w.studio, 'pull_settlement', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, ...Q3, idempotencyKey: 'p4a-person-pull' }));
  const input = { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, eventId: FEE.id, resolution: 'handled_outside', reason: 'von Hand gebucht', idempotencyKey: 'p4a-res' };
  const viaRest = rest(w.agent, 'resolve_settlement_event', input);
  const id = drafted(viaRest);
  assert.equal(viaRest.dialCapability, 'post');
  const viaMcp = mcp(w.agent, 'resolve_settlement_event', { ...input, idempotencyKey: 'p4a-res-mcp' });
  assert.equal(viaMcp.drafted, true, JSON.stringify(viaMcp));
  assert.equal(count(w, 'settlement_event_override'), 0, 'drafting writes no answer');
  // The grant does not reach it (resolve is in no grant family).
  grantDecide(w);
  openSettlement(w);
  assert.equal(rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: id }).grantExclusion, 'not_a_bank_decision');
  assert.equal(count(w, 'settlement_event_override'), 0);
  // A person's click runs it, as that person.
  const approved = rest(w.studio, 'approve_drafted_action', { workspaceId: w.ws, actionId: id });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.deepEqual(w.store.db.prepare('SELECT resolution, actor FROM settlement_event_override WHERE workspace_id = ?').all(w.ws), [{ resolution: 'handled_outside', actor: 'studio' }]);
  // The owner's word runs the replay of that very Vorschlag (critic MEDIUM 3: explain's claim is the engine's).
  setting(w, 'agent.approve_on_owner_word', 'on');
  const second = drafted(rest(w.agent, 'resolve_settlement_event', { ...input, eventId: SALE.id, idempotencyKey: 'p4a-res-word' }));
  const onWord = rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: second, ownerWord: { quote: 'Ja, das war von Hand gebucht.', saidAt: NOW } });
  assert.equal(onWord.ok, true, JSON.stringify(onWord));
  assert.equal(count(w, 'settlement_event_override'), 2);
  // The dial at auto: the agent's call runs, and the verb refuses it; nothing is written. explain says so too.
  dial(w, 'auto');
  const auto = rest(w.agent, 'resolve_settlement_event', { ...input, resolution: 'withdraw_handled', idempotencyKey: 'p4a-res-auto' });
  assert.equal(auto.error, 'human_only', JSON.stringify(auto));
  assert.equal(count(w, 'settlement_event_override'), 2);
  const told = must(rest(w.agent, 'explain_permission', { workspaceId: w.ws, verb: 'resolve_settlement_event', input: { ...input, resolution: 'withdraw_handled', idempotencyKey: 'p4a-res-xp' } }));
  assert.deepEqual([told.verdict, told.reason], ['refuse', 'human_only'], JSON.stringify(told));
});

test('[GUARD draft-mode] set_settlement_source with a reference drafts; a literal token is still refused; a person\'s approval saves it', () => {
  const w = p4World();
  const args = { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, baseUrl: BASE, fromDate: '2026-07-01' };
  // A literal token: secret_as_argument on both doors, no Vorschlag, the value nowhere.
  const lit = rest(w.agent, 'set_settlement_source', { ...args, feedToken: TOKEN, idempotencyKey: 'p4a-lit' });
  assert.equal(lit.error, 'secret_as_argument', JSON.stringify(lit));
  assert.equal(mcp(w.agent, 'set_settlement_source', { ...args, feedToken: TOKEN, idempotencyKey: 'p4a-lit-mcp' }).error, 'secret_as_argument');
  assert.equal(count(w, 'agent_action'), 0, 'no Vorschlag for a literal token');
  assert.equal(bookContains(w.store, TOKEN), null);
  // A reference: a Vorschlag under post, nothing saved.
  const r = rest(w.agent, 'set_settlement_source', { ...args, feedTokenRef: VAULT_REF, idempotencyKey: 'p4a-ref' });
  const id = drafted(r);
  assert.equal(r.dialCapability, 'post');
  assert.equal(count(w, 'settlement_source'), 0, 'the agent saved nothing');
  assert.equal(JSON.parse(rowOf(w, id).payload_json).feedTokenRef, VAULT_REF, 'the Vorschlag shows the reference a person approves');
  // Neither the grant nor the owner's word releases it (the replay as the agent is refused human_only).
  grantDecide(w);
  openSettlement(w);
  assert.equal(rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: id }).grantExclusion, 'not_a_bank_decision');
  setting(w, 'agent.approve_on_owner_word', 'on');
  assert.equal(rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: id, ownerWord: { quote: 'Ja, speichere die Quelle.', saidAt: NOW } }).error, 'human_only');
  assert.equal(count(w, 'settlement_source'), 0);
  // The owner's click saves it as the owner, bound to the address it names.
  const saved = rest(w.studio, 'approve_drafted_action', { workspaceId: w.ws, actionId: id });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const row = w.store.db.prepare('SELECT token_ref, token_address, updated_by FROM settlement_source WHERE workspace_id = ?').get(w.ws);
  assert.equal(row.token_ref, VAULT_REF);
  assert.equal(row.updated_by, 'studio');
  assert.ok(row.token_address.startsWith(BASE), 'bound to the saved address');
  assert.equal(bookContains(w.store, VAULT_TOKEN), null, 'the vault value never entered the book');
  // The dial at auto: the agent's own call is refused human_only, nothing saved over the owner's.
  dial(w, 'auto');
  const auto = rest(w.agent, 'set_settlement_source', { ...args, baseUrl: 'https://anderswo.example', feedTokenRef: VAULT_REF, idempotencyKey: 'p4a-ref-auto' });
  assert.equal(auto.error, 'human_only', JSON.stringify(auto));
  assert.equal(w.store.db.prepare('SELECT base_url FROM settlement_source WHERE workspace_id = ?').get(w.ws).base_url, BASE);
});

test('without a reference the agent still gets the one-time paste link, not a Vorschlag', () => {
  const w = p4World();
  const r = rest(w.agent, 'set_settlement_source', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, baseUrl: BASE, fromDate: '2026-07-01', idempotencyKey: 'p4a-need' });
  assert.equal(r.error, 'needs_secret', JSON.stringify(r));
  assert.ok(r.pasteAt.path.startsWith('/till-secret/'));
  assert.equal(count(w, 'agent_action'), 0);
});

// ================================================================================================
// 6. explain_permission follows the engine (it reads grantExclusionFor, never a copy)
// ================================================================================================

test('explain_permission names the grant for a settlement Vorschlag exactly when the families and the digest allow it', () => {
  const w = p4World();
  const ask = (verb, input) => must(rest(w.agent, 'explain_permission', { workspaceId: w.ws, verb, input }));
  const pull = { system: SYSTEM, processor: PROCESSOR, ...Q3, expectReviewSha256: 'a'.repeat(64), idempotencyKey: 'p4a-xp' };
  let a = ask('pull_settlement', pull);
  assert.equal(a.verdict, 'draft');
  assert.equal(a.release.includes('grant'), false);
  assert.ok(a.fixes.some((f) => f.setting === 'agent.decide_proposals_families' && f.value === 'settlement'), JSON.stringify(a.fixes));
  grantDecide(w);
  openSettlement(w);
  a = ask('pull_settlement', pull);
  assert.ok(a.release.includes('grant'), JSON.stringify(a));
  // Without the digest the engine excludes it, and so does the answer.
  const { expectReviewSha256: _d, ...noDigest } = pull;
  a = ask('pull_settlement', noDigest);
  assert.equal(a.release.includes('grant'), false, JSON.stringify(a));
  // A source with a reference: drafted, a person's click only (the replay must run as the person).
  a = ask('set_settlement_source', { system: SYSTEM, processor: PROCESSOR, baseUrl: BASE, fromDate: '2026-07-01', feedTokenRef: VAULT_REF, idempotencyKey: 'p4a-xp-s' });
  assert.equal(a.verdict, 'draft', JSON.stringify(a));
  assert.deepEqual(a.release, ['click']);
  // The settlement answers: the owner's word releases them once it is on, exactly as the engine runs them.
  const resolveIn = { system: SYSTEM, processor: PROCESSOR, eventId: SALE.id, resolution: 'not_test', idempotencyKey: 'p4a-xp-r' };
  const ignoreIn = { system: SYSTEM, processor: PROCESSOR, eventId: SALE.id, ignored: true, idempotencyKey: 'p4a-xp-i' };
  assert.deepEqual(ask('resolve_settlement_event', resolveIn).release, ['click']);
  setting(w, 'agent.approve_on_owner_word', 'on');
  assert.deepEqual(ask('resolve_settlement_event', resolveIn).release, ['click', 'owner_word']);
  assert.deepEqual(ask('set_settlement_event_ignored', ignoreIn).release, ['click', 'grant', 'owner_word']);
  // An import the agent brings: the grant while agent.grant_imports_agent_files is on (the owner's default), not off.
  const importIn = { settlement: docOf(OCTOBER), expectReviewSha256: 'b'.repeat(64), idempotencyKey: 'p4a-xp-imp' };
  assert.equal(ask('import_settlement', importIn).release.includes('grant'), true, 'on by default');
  closeFiles(w);
  const closed = ask('import_settlement', importIn);
  assert.equal(closed.release.includes('grant'), false);
  assert.ok(closed.fixes.some((f) => f.setting === 'agent.grant_imports_agent_files' && f.value === 'on'), `explain names the way back: ${JSON.stringify(closed.fixes)}`);
  openFiles(w);
  assert.equal(ask('import_settlement', importIn).release.includes('grant'), true);
});

// ================================================================================================
// 7. The P4a critic, round 1: each fix measured on rows, and the surviving mutations
// ================================================================================================

test('[GUARD template-person-only] a booking template is a person\'s click only: the grant and the owner\'s word refuse it, new or edit; the pin keeps an old proposal from replacing a newer save', () => {
  const w = p4World();
  grantDecide(w);
  openSettlement(w);
  setting(w, 'agent.approve_on_owner_word', 'on');
  const changes = count(w, 'settlement_template_change');
  const edit = drafted(rest(w.agent, 'set_settlement_template', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, clearingAccountId: w.acc('1095'), kinds: { ...templateKinds(w), sale: { action: 'skip' } }, idempotencyKey: 'p4a-tpo-edit' }));
  const fresh = newTemplate(w, 'p4a-tpo-new');
  for (const id of [edit, fresh]) {
    const byGrant = rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: id });
    assert.deepEqual([byGrant.error, byGrant.reason, byGrant.grantExclusion], ['permission_denied', 'outside_grant', 'template_person_only'], JSON.stringify(byGrant));
    const onWord = rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: id, ownerWord: { quote: 'Ja, speichere die Vorlage.', saidAt: NOW } });
    assert.deepEqual([onWord.error, onWord.reason, onWord.ownerWordExclusion], ['permission_denied', 'owner_word_excluded', 'template_person_only'], JSON.stringify(onWord));
    assert.equal(rowOf(w, id).status, 'pending', 'a person decides it');
  }
  assert.equal(count(w, 'settlement_template_change'), changes, 'nothing was saved');
  // The pin (every approver): a person saves a template for the new source first; the old proposal is stale.
  const templateOf = (system) => w.store.db.prepare('SELECT template_json FROM settlement_template WHERE workspace_id = ? AND source_system = ?').get(w.ws, system.toLowerCase())?.template_json;
  must(rest(w.studio, 'set_settlement_template', { workspaceId: w.ws, system: NEW_SYSTEM, processor: PROCESSOR, clearingAccountId: w.acc('1095'), kinds: { ...templateKinds(w), refund: { action: 'skip' } }, idempotencyKey: 'p4a-tpo-person' }));
  const persons = templateOf(NEW_SYSTEM);
  const clicked = rest(w.studio, 'approve_drafted_action', { workspaceId: w.ws, actionId: fresh });
  assert.equal(clicked.error, 'vorschlag_stale', JSON.stringify(clicked));
  assert.equal(templateOf(NEW_SYSTEM), persons, 'the person\'s newer template stands');
  // A fresh proposal a person clicks replaces a template, as a person may.
  const again = drafted(rest(w.agent, 'set_settlement_template', { workspaceId: w.ws, system: NEW_SYSTEM, processor: PROCESSOR, clearingAccountId: w.acc('1095'), kinds: templateKinds(w), idempotencyKey: 'p4a-tpo-again' }));
  assert.equal(rest(w.studio, 'approve_drafted_action', { workspaceId: w.ws, actionId: again }).ok, true);
  assert.notEqual(templateOf(NEW_SYSTEM), persons);
});

test('[GUARD template-person-only] the engine predicates name it for every call, and explain_permission and tools.json derive it', async () => {
  const w = p4World();
  grantDecide(w);
  openSettlement(w);
  setting(w, 'agent.approve_on_owner_word', 'on');
  const ctx = makeContext(w.store, { workspaceId: w.ws, actor: 'agent', clock: w.clock, ids: w.ids });
  const row = (system) => ({ actor: 'agent', action_tool: 'set_settlement_template', dial_capability: 'post', payload_json: JSON.stringify({ system, processor: PROCESSOR }) });
  for (const system of [SYSTEM, NEW_SYSTEM, 'x'.repeat(101)]) {
    assert.equal(grantExclusionFor('approve', row(system), ctx), 'template_person_only', system);
    assert.deepEqual(ownerWordExclusionFor(ctx, row(system), ownerWordExcludedFamilies(ctx)), { kind: 'template_person_only' }, system);
  }
  assert.equal(grantExclusionFor('approve', row(NEW_SYSTEM), null), 'template_person_only', 'no book at hand');
  for (const system of [SYSTEM, NEW_SYSTEM]) {
    const a = must(rest(w.agent, 'explain_permission', { workspaceId: w.ws, verb: 'set_settlement_template', input: { system, processor: PROCESSOR, clearingAccountId: w.acc('1095'), kinds: templateKinds(w), idempotencyKey: 'p4a-xp-t' } }));
    assert.deepEqual([a.verdict, a.release], ['draft', ['click']], `${system}: ${JSON.stringify(a)}`);
  }
  const { buildToolsJson } = await import('../../scripts/generate-tools-json.mjs');
  const tool = buildToolsJson().tools.find((t) => t.name === 'set_settlement_template');
  assert.deepEqual({ grant: tool.release.grant, ownerWord: tool.release.ownerWord, grantFamily: tool.release.grantFamily }, { grant: false, ownerWord: false, grantFamily: undefined });
});

test('[GUARD source-pin] an agent\'s source proposal goes stale when a person saves the source after it; the person\'s save stands', () => {
  const w = p4World();
  const args = { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, fromDate: '2026-07-01' };
  const id = drafted(rest(w.agent, 'set_settlement_source', { ...args, baseUrl: BASE, feedTokenRef: VAULT_REF, idempotencyKey: 'p4a-sp-agent' }));
  must(rest(w.studio, 'set_settlement_source', { ...args, baseUrl: 'https://neu.kurswerk.example', feedToken: TOKEN, idempotencyKey: 'p4a-sp-person' }));
  const before = w.store.db.prepare('SELECT base_url, token_ref FROM settlement_source WHERE workspace_id = ?').get(w.ws);
  const clicked = rest(w.studio, 'approve_drafted_action', { workspaceId: w.ws, actionId: id });
  assert.equal(clicked.error, 'vorschlag_stale', JSON.stringify(clicked));
  assert.deepEqual(w.store.db.prepare('SELECT base_url, token_ref FROM settlement_source WHERE workspace_id = ?').get(w.ws), before, 'the person\'s save stands');
  assert.equal(rowOf(w, id).status, 'stale');
});

test('[GUARD agent-file] while agent.grant_imports_agent_files is off the grant never books a file the agent brought; the feed pull still rides it', () => {
  const w = p4World();
  personSource(w);
  grantDecide(w);
  openSettlement(w);
  closeFiles(w);
  const fileReview = must(rest(w.agent, 'settlement_review', { workspaceId: w.ws, settlement: docOf(OCTOBER), ...Q4 }));
  const feedReview = must(rest(w.agent, 'settlement_review', { workspaceId: w.ws, ...Q3 }));
  const imp = drafted(rest(w.agent, 'import_settlement', { workspaceId: w.ws, settlement: docOf(OCTOBER), expectReviewSha256: fileReview.reviewSha256, idempotencyKey: 'p4a-af-imp' }));
  const pull = drafted(rest(w.agent, 'pull_settlement', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, ...Q3, expectReviewSha256: feedReview.reviewSha256, idempotencyKey: 'p4a-af-pull' }));
  const refusedImp = rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: imp });
  assert.equal(refusedImp.grantExclusion, 'agent_supplied_file', JSON.stringify(refusedImp));
  assert.equal(count(w, 'settlement_event'), 0, 'the file booked nothing');
  assert.equal(rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: pull }).ok, true, 'the pull rides the grant');
  assert.equal(count(w, 'settlement_event'), 2);
  // A widening stored by nobody live counts for nothing (fail closed), and so does a row that no longer fits.
  openFiles(w);
  const setBy = (who) => w.store.db.prepare('UPDATE workspace_setting SET updated_by = ? WHERE workspace_id = ? AND key = ?').run(who, w.ws, 'agent.grant_imports_agent_files');
  setBy('agent');
  assert.equal(rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: imp }).grantExclusion, 'agent_supplied_file');
  setBy('studio');
  const raw = w.store.db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(w.ws, 'agent.grant_imports_agent_files').value_json;
  w.store.db.prepare('UPDATE workspace_setting SET value_json = ? WHERE workspace_id = ? AND key = ?').run(JSON.stringify('maybe'), w.ws, 'agent.grant_imports_agent_files');
  assert.equal(rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: imp }).grantExclusion, 'agent_supplied_file', 'a stale row is off');
  w.store.db.prepare('UPDATE workspace_setting SET value_json = ? WHERE workspace_id = ? AND key = ?').run(raw, w.ws, 'agent.grant_imports_agent_files');
  const ran = rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: imp });
  assert.equal(ran.ok, true, JSON.stringify(ran));
  assert.equal(count(w, 'settlement_event'), 3, 'on: the file books exactly what its review showed');
});

test('[GUARD agent-file revoked] an on stored by someone who no longer holds manage_agent_dial reads off: the default does not stand in for it', () => {
  const w = p4World();
  personSource(w);
  grantDecide(w);
  openSettlement(w);
  // On is the default, so a stored on needs a change first (setting the default stores nothing).
  closeFiles(w);
  openFiles(w);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(w.ws, 'agent.grant_imports_agent_files').n, 1, 'an on is stored');
  const review = must(rest(w.agent, 'settlement_review', { workspaceId: w.ws, settlement: docOf(OCTOBER), ...Q4 }));
  const imp = drafted(rest(w.agent, 'import_settlement', { workspaceId: w.ws, settlement: docOf(OCTOBER), expectReviewSha256: review.reviewSha256, idempotencyKey: 'p4a-afr-imp' }));
  // Provision the book first (an unprovisioned one grants every actor every write, D196 F1): the first invite seats
  // the local actors as owners. Then the stored on names a signer who is no member.
  must(rest(w.studio, 'invite_member', { workspaceId: w.ws, email: 'gone@kurswerk.example', role: 'viewer', idempotencyKey: 'p4a-afr-inv' }));
  w.store.db.prepare("UPDATE workspace_setting SET updated_by = 'member:gone' WHERE workspace_id = ? AND key = 'agent.grant_imports_agent_files'").run(w.ws);
  const r = rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: imp });
  assert.equal(r.grantExclusion, 'agent_supplied_file', JSON.stringify(r).slice(0, 300));
  assert.equal(count(w, 'settlement_event'), 0, 'nothing booked');
});

test('[GUARD agent-file default] the owner\'s default (21.11.2026) is on: with no setting stored the grant books a file the agent brought, and the trail names the agent, the digest and the grant', () => {
  const w = p4World();
  personSource(w);
  grantDecide(w);
  openSettlement(w);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(w.ws, 'agent.grant_imports_agent_files').n, 0, 'nothing stored');
  const review = must(rest(w.agent, 'settlement_review', { workspaceId: w.ws, settlement: docOf(OCTOBER), ...Q4 }));
  const imp = drafted(rest(w.agent, 'import_settlement', { workspaceId: w.ws, settlement: docOf(OCTOBER), expectReviewSha256: review.reviewSha256, idempotencyKey: 'p4a-afd-imp' }));
  const ran = rest(w.agent, 'approve_drafted_action', { workspaceId: w.ws, actionId: imp });
  assert.equal(ran.ok, true, JSON.stringify(ran));
  assert.equal(count(w, 'settlement_event'), 1, 'the file booked what its review showed');
  const row = rowOf(w, imp);
  assert.equal(row.actor, 'agent', 'who supplied the file');
  assert.equal(JSON.parse(row.payload_json).expectReviewSha256, review.reviewSha256, 'its digest');
  assert.ok(historyOf(w, imp).some((e) => e.event === 'decided_under_grant' && e.decision === 'approved'), 'booked under the grant');
});

test('[M4b] a families widening stored by a governed seat is narrowed, also a served agent member whose role holds manage_agent_dial', () => {
  const w = p4World();
  const invite = must(rest(w.studio, 'invite_member', { workspaceId: w.ws, email: 'bot@kurswerk.example', role: 'owner', kind: 'agent', idempotencyKey: 'p4a-bot' }));
  const seen = resolveServedActor(w.store, 'bot@kurswerk.example');
  must(getAction('accept_invite').run({ ...w.studio, actor: seen.actor, subject: seen.subject, identitySource: seen.identitySource }, { token: invite.token }));
  const bot = resolveServedActor(w.store, 'bot@kurswerk.example').actor;
  assert.notEqual(bot, 'agent');
  openSettlement(w);
  openFiles(w);
  const ctx = makeContext(w.store, { workspaceId: w.ws, actor: 'agent', clock: w.clock, ids: w.ids });
  assert.deepEqual([...grantFamiliesInForce(ctx)].sort(), ['bank', 'settlement'], 'stored by a live person');
  for (const key of ['agent.decide_proposals_families', 'agent.grant_imports_agent_files']) {
    w.store.db.prepare('UPDATE workspace_setting SET updated_by = ? WHERE workspace_id = ? AND key = ?').run(bot, w.ws, key);
  }
  assert.deepEqual([...grantFamiliesInForce(ctx)], ['bank'], 'the bot\'s widening counts for nothing');
  const importRow = { actor: 'agent', action_tool: 'import_settlement', dial_capability: 'post', payload_json: JSON.stringify({ settlement: {}, expectReviewSha256: 'c'.repeat(64) }) };
  assert.equal(grantExclusionFor('approve', importRow, ctx), 'family_not_granted');
});

test('[M5b] the reach is re-read at the status flip: an act that commits no transaction does not execute over a family closed meanwhile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-p4a-flip-'));
  const location = join(dir, 'book.db');
  const w = p4World({ location });
  const id = drafted(rest(w.agent, 'set_settlement_event_ignored', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, eventId: 'kw:sale:9992', ignored: true, idempotencyKey: 'p4a-flip' }));
  grantDecide(w);
  openSettlement(w);
  const ctx = makeContext(w.store, { workspaceId: w.ws, actor: 'agent', clock: w.clock, ids: w.ids });
  const other = new Database(location);
  registerAccessGate(other); // a raw connection to a store file: the access triggers call it
  // An act that answers from a memo and writes nothing (a spent key): only the flip's transaction reads the reach.
  const invoke = () => {
    other.prepare("UPDATE workspace_setting SET value_json = '\"bank\"' WHERE workspace_id = ? AND key = 'agent.decide_proposals_families'").run(w.ws);
    return ok({ inclusionId: 'stlinc_memo', state: 'ignored' });
  };
  const r = approveDraftedAction(ctx, invoke, { actionId: id });
  other.close();
  assert.equal(r.reason, 'grant_revoked', JSON.stringify(r));
  const row = w.store.db.prepare('SELECT status, history_json FROM agent_action WHERE workspace_id = ? AND id = ?').get(w.ws, id);
  assert.equal(row.status, 'pending', 'the flip did not commit');
  assert.deepEqual(JSON.parse(row.history_json ?? '[]'), [], 'no decided_under_grant entry');
  w.store.close();
  rmSync(dir, { recursive: true, force: true });
});

for (const change of ['override', 'inclusion']) {
  test(`[M13] a resolve_settlement_event proposal goes stale when a person writes another answer after it (${change})`, () => {
    const w = p4World();
    personSource(w);
    must(rest(w.studio, 'pull_settlement', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, ...Q3, idempotencyKey: 'p4a-m13-pull' }));
    const id = drafted(rest(w.agent, 'resolve_settlement_event', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, eventId: FEE.id, resolution: 'handled_outside', idempotencyKey: 'p4a-m13' }));
    if (change === 'override') must(rest(w.studio, 'resolve_settlement_event', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, eventId: SALE.id, resolution: 'handled_outside', idempotencyKey: 'p4a-m13-person' }));
    else must(rest(w.studio, 'set_settlement_event_ignored', { workspaceId: w.ws, system: SYSTEM, processor: PROCESSOR, eventId: 'kw:sale:9990', ignored: true, idempotencyKey: 'p4a-m13-person' }));
    const overrides = count(w, 'settlement_event_override');
    const clicked = rest(w.studio, 'approve_drafted_action', { workspaceId: w.ws, actionId: id });
    assert.equal(clicked.error, 'vorschlag_stale', JSON.stringify(clicked));
    assert.equal(count(w, 'settlement_event_override'), overrides, 'nothing ran');
    assert.equal(rowOf(w, id).status, 'stale');
  });
}

