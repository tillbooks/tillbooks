// D213 phase 3 (R2 of the MCP-first audit): secret references for the settlement feed token, the one-time
// paste page, and the security review of 20.11.2026 (the address binding, foreign references are the owner's).
//
// SYNTHETIC DATA ONLY: the platform ("Kurswerk"), the processor ("Zahlfix"), every token, path, vault name and
// amount is invented here. EVERY secret source is a FAKE port: no test spawns `security` or `op`, reads the
// real environment for a secret, or opens a real dotenv file; the paste page writes to an in-memory store.
//
// The INVARIANTS are marked [INVARIANT ...] for the non-author critic, each naming the code it guards.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeContext } from '../../dist/core/context.js';
import { setSettlementSource, getSettlementSource, pullSettlement, prevalidatePullSettlement } from '../../dist/core/settlement/index.js';
import { describeSettlementPaste, fetchFeedDocument, redeemSettlementPaste } from '../../dist/core/settlement/source.js';
import { parseSecretRef, isMintedReference } from '../../dist/core/secrets/secretRef.js';
import { resolveSecretRef, dotenvValue } from '../../dist/core/secrets/resolve.js';
import { pasteFormNonce } from '../../dist/core/secrets/pasteSession.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { verbArgsIdentity } from '../../dist/core/agent/argsIdentity.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { callTool } from '../../dist/api/mcp.js';
import { createLocalHttpRouter } from '../../dist/api/local-http.js';
import { PASTE_CSP, pasteFormHtml } from '../../dist/api/paste-face.js';
import { assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, setTemplate, templateKinds, must, refused, SYSTEM, PROCESSOR } from './support.mjs';
import { setSettlementTemplate } from '../../dist/core/settlement/index.js';

afterEach(assertClaimInvariantHolds);

const NOW = '2026-10-05T08:00:00.000Z';
const BASE = 'https://kurswerk.example';
const OTHER = 'https://elsewhere.example';
// Placeholder tokens of the feed alphabet; none of them is a real credential.
const VAULT_TOKEN = 'kw_vault_token_0123456789abcdef';
const PASTED = 'kw_pasted_token_fedcba9876543210';
const LITERAL = 'kw_literal_token_00112233445566';
const SUPPORT_DIR = mkdtempSync(join(tmpdir(), 'till-secretrefs-'));

/** Fake secret sources: every read counted, nothing real reached. */
function fakeSources(values = {}) {
  const reads = [];
  return {
    reads,
    ports: {
      keychain: { read: (service, account) => (reads.push(['keychain', service, account]), values[`keychain:${service}/${account}`] ?? null) },
      op: { read: (ref) => (reads.push(['op', ref]), values[ref] ?? null) },
      env: { get: (name) => (reads.push(['env', name]), values[`env:${name}`]) },
      dotenv: { readFile: (path) => (reads.push(['dotenv', path]), values[`file:${path}`] ?? null) },
    },
  };
}

/** Ports that fail the test if reached: a malformed reference must never get this far. */
const tripwire = () => {
  const boom = () => {
    throw new Error('a port was reached');
  };
  return { keychain: { read: boom }, op: { read: boom }, env: { get: boom }, dotenv: { readFile: boom } };
};

/** A feed host whose Keychain is a Map, whose fetches are recorded, and whose sources are fakes. */
function memoryFeed(sources, respond) {
  const tokens = new Map();
  const calls = [];
  return {
    tokens,
    calls,
    port: {
      secretStore: 'memory',
      storeToken: (ref, token) => (tokens.set(ref, token), { ok: true }),
      deleteToken: (ref) => (tokens.delete(ref), { ok: true }),
      hasToken: (ref) => tokens.has(ref),
      secretSources: {
        ...sources.ports,
        // The paste page's item is read back through the same Keychain the store writes.
        keychain: {
          read: (service, account) => (service === 'till-settlement-feed' && tokens.has(account) ? tokens.get(account) : sources.ports.keychain.read(service, account)),
        },
      },
      fetchFeed(req) {
        calls.push({ url: req.url, tokenRef: req.tokenRef, token: req.token });
        const token = req.token ?? tokens.get(req.tokenRef);
        if (token === undefined) return { kind: 'no_token' };
        return respond(req, token);
      },
    },
  };
}

function feedDoc() {
  return {
    schema: 'till-settlement/v1',
    source: { system: SYSTEM, processor: PROCESSOR, entity: 'Muster Grafik GmbH' },
    currency: 'CHF',
    complete: true,
    events: [
      {
        id: 'kw:sale:9001',
        kind: 'sale',
        day: '2026-08-03',
        currency: 'CHF',
        amount: '54.05',
        net: '50.00',
        vat: { amount: '4.05', code: 'PRODUCER-CODE', rate: 8.1 },
        refs: { paymentIntentId: 'pi_inv_9001', chargeId: 'ch_inv_9001', test: false },
      },
    ],
  };
}

const serveFor = (expected) => (req, token) =>
  token === expected ? { kind: 'response', status: 200, body: JSON.stringify(feedDoc()) } : { kind: 'response', status: 401, body: '{"error":"unauthorized"}' };

/** A capability port that holds everything but the owner's `manage_agent_dial` (a bookkeeper). */
const bookkeeper = { assert: (c) => (c === 'manage_agent_dial' ? { ok: false, error: 'permission_denied', capability: c } : { ok: true }) };

function refWorld(values = {}, expected = VAULT_TOKEN, shared = undefined) {
  const t = settlementWorld();
  const sources = shared?.sources ?? fakeSources(values);
  const feed = shared?.feed ?? memoryFeed(sources, serveFor(expected));
  const clock = { at: NOW, now() { return this.at; } };
  const ctxAs = (actor, extra = {}) => makeContext(t.store, { workspaceId: t.workspaceId, actor, clock, ids: t.ids, settlementFeed: feed.port, ...extra });
  const owner = ctxAs('user_1');
  return { ...t, sources, feed, clock, owner, keeper: ctxAs('user_1', { capabilities: bookkeeper }), agent: ctxAs('agent'), ctxAs };
}

const key = () => `k-${Math.random()}`;
const save = (ctx, extra = {}) => setSettlementSource(ctx, { system: SYSTEM, processor: PROCESSOR, baseUrl: BASE, fromDate: '2026-07-01', idempotencyKey: key(), ...extra });
const on = (ctx, k) => must(settingsSet(ctx, { key: k, value: 'on', reason: 'Testfall', idempotencyKey: `on-${k}-${Math.random()}` }));
const row = (t) => t.store.db.prepare('SELECT token_ref, token_address, base_url FROM settlement_source WHERE workspace_id = ?').get(t.workspaceId);
const pull = (ctx, k = key()) => pullSettlement(ctx, { system: SYSTEM, processor: PROCESSOR, from: '2026-08-01', to: '2026-08-31', idempotencyKey: k });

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

// ================================================================================================
// 1. The grammar and the resolver
// ================================================================================================

test('[INVARIANT ref-grammar] a malformed reference is refused invalid_input before any port is reached', () => {
  // Guards secretRef.ts parseSecretRef (FORBIDDEN, the per-kind shapes) and resolve.ts step 1.
  const t = refWorld();
  for (const k of ['secrets.allow_env', 'secrets.allow_dotenv', 'secrets.allow_keychain_other']) on(t.owner, k);
  const bad = [
    'keychain:svc;rm -rf/acct',
    'keychain:svc/acct/more',
    'keychain:-svc/acct',
    'keychain:svc/$(id)',
    'op://vault/item/field?attribute=otp',
    'op://vault/item',
    'op://vault/it`em/field',
    'env:A$B',
    'env:1ABC',
    'env:PATH;id',
    'dotenv:relative/file.env#KEY',
    'dotenv:/home/u/../etc/x.env#KEY',
    'dotenv:/home/u/./x.env#KEY',
    'dotenv:/home//u/x.env#KEY',
    'dotenv:/home/u/x.env#KEY#MORE',
    'dotenv:/home/u/x.env#K-EY',
    'dotenv:/home/u/x.env',
    "env:'NAME'",
    'env:NAME\nPATH',
    ' env:NAME',
    'file:/etc/passwd',
    '',
    'x'.repeat(2000),
  ];
  for (const value of bad) {
    const r = resolveSecretRef(t.owner, value, tripwire());
    refused(r, 'invalid_input', value);
    assert.equal(r.field, 'feedTokenRef');
    refused(save(t.owner, { feedTokenRef: value }), 'invalid_input', `save ${value}`);
  }
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_source').get().n, 0, 'nothing was saved');
});

test('each kind resolves through its own fake port, and is refused secret_ref_disabled while its setting is off', () => {
  const values = {
    'keychain:till-settlement-feed/stl-0123456789abcdef': 'v-keychain-own-000000',
    'keychain:kurswerk/feed': 'v-keychain-other-0000',
    'op://Privat/Kurswerk Feed/token': 'v-op-000000000000000',
    'env:KURSWERK_FEED_TOKEN': 'v-env-00000000000000',
    'file:/Users/muster/kurswerk/.env': '# invented\nexport OTHER=x\nKURSWERK_TOKEN="v-dotenv-000000000000" # c\n',
  };
  const t = refWorld(values);
  const cases = [
    ['keychain:till-settlement-feed/stl-0123456789abcdef', 'v-keychain-own-000000', null],
    ['op://Privat/Kurswerk Feed/token', 'v-op-000000000000000', null],
    ['keychain:kurswerk/feed', 'v-keychain-other-0000', 'secrets.allow_keychain_other'],
    ['env:KURSWERK_FEED_TOKEN', 'v-env-00000000000000', 'secrets.allow_env'],
    ['dotenv:/Users/muster/kurswerk/.env#KURSWERK_TOKEN', 'v-dotenv-000000000000', 'secrets.allow_dotenv'],
  ];
  for (const [ref, value, setting] of cases) {
    if (setting !== null) {
      const before = t.sources.reads.length;
      const off = refused(resolveSecretRef(t.owner, ref, t.sources.ports), 'secret_ref_disabled', ref);
      assert.equal(off.setting, setting);
      assert.equal(t.sources.reads.length, before, 'a switched-off reference reaches no port');
      on(t.owner, setting);
    }
    const r = resolveSecretRef(t.owner, ref, t.sources.ports);
    assert.equal(r.ok, true, `${ref}: ${JSON.stringify(r)}`);
    assert.equal(r.value, value);
  }
  // Switched off again: refused.
  must(settingsSet(t.owner, { key: 'secrets.allow_op', value: 'off', reason: 'Testfall', idempotencyKey: 'op-off' }));
  refused(resolveSecretRef(t.owner, 'op://Privat/Kurswerk Feed/token', t.sources.ports), 'secret_ref_disabled');
  assert.equal(dotenvValue("A='x y'\nB=z", 'A'), 'x y');
});

test('[INVARIANT unresolved-no-value] an unresolvable reference is secret_unresolved naming the kind, never the value', () => {
  // Guards resolve.ts steps 3 and 4: absent, a throwing port, and a value of the wrong shape.
  const t = refWorld({ 'op://Privat/Item/field': 'not a token: has spaces and ; semicolons' });
  const missing = refused(resolveSecretRef(t.owner, 'op://Privat/Missing/field', t.sources.ports), 'secret_unresolved');
  assert.deepEqual([missing.kind, missing.cause], ['op', 'not_found']);
  const shape = refused(resolveSecretRef(t.owner, 'op://Privat/Item/field', t.sources.ports, /^[A-Za-z0-9._~+/=-]{16,512}$/), 'secret_unresolved');
  assert.equal(shape.cause, 'shape');
  assert.equal(JSON.stringify(shape).includes('semicolons'), false, 'the value is never in the refusal');
  const throws = { op: { read: () => { throw new Error('boom: v-secret-in-message'); } } };
  const failed = refused(resolveSecretRef(t.owner, 'op://Privat/Item/field', throws), 'secret_unresolved');
  assert.equal(failed.cause, 'failed');
  assert.equal(JSON.stringify(failed).includes('v-secret'), false);
  const none = refused(resolveSecretRef(t.owner, 'op://Privat/Item/field', { keychain: { read: () => 'x' } }), 'secret_unresolved');
  assert.equal(none.cause, 'source_unavailable');
});

// ================================================================================================
// 2. The save keeps a reference, never a value; the pull resolves it
// ================================================================================================

test('[INVARIANT ref-not-value] a saved reference is the only thing stored; the pull resolves it at pull time', () => {
  // Guards source.ts saveSource (token_ref = the reference) and fetchFeedDocument (THE ONE PLACE).
  const t = refWorld({ 'op://Privat/Kurswerk/token': VAULT_TOKEN });
  const saved = must(save(t.owner, { feedTokenRef: 'op://Privat/Kurswerk/token' }));
  assert.equal(saved.tokenChanged, true);
  assert.equal(t.sources.reads.length, 0, 'a save never reads the vault');
  assert.equal(bookContains(t.store, VAULT_TOKEN), null, 'the value is in no table');
  assert.deepEqual({ ...row(t) }, { token_ref: 'op://Privat/Kurswerk/token', token_address: `${BASE}/api/accounting/till-settlement`, base_url: BASE });
  const view = must(getSettlementSource(t.owner, {})).sources[0];
  assert.deepEqual([view.tokenStored, view.tokenRef, view.tokenRefKind], [true, 'op://Privat/Kurswerk/token', 'op']);
  setTemplate(t, t.owner);
  const pulled = must(pull(t.owner));
  assert.equal(pulled.import.booked >= 1, true);
  assert.equal(t.sources.reads.filter((r) => r[0] === 'op').length, 1, 'resolved once, at the pull');
  assert.equal(t.feed.calls.length, 1);
  assert.equal(t.feed.calls[0].token, VAULT_TOKEN, 'the port got the resolved value with the call');
  assert.equal(t.feed.calls[0].url.startsWith(`${BASE}/api/accounting/till-settlement?`), true);
  assert.equal(bookContains(t.store, VAULT_TOKEN), null, 'still in no table after the pull');
  // The reference stops resolving: the pull refuses, naming the kind, and fetches nothing.
  delete t.sources.ports.op;
  t.sources.ports.op = { read: () => null };
  t.feed.port.secretSources.op = t.sources.ports.op;
  const gone = refused(pull(t.owner), 'secret_unresolved');
  assert.equal(gone.kind, 'op');
  assert.equal(t.feed.calls.length, 1, 'nothing fetched');
});

test('a reference replacing a literal token deletes TILL\'s own Keychain item; references are never deleted', () => {
  const t = refWorld({ 'op://Privat/Kurswerk/token': VAULT_TOKEN });
  must(save(t.owner, { feedToken: LITERAL }));
  assert.equal(t.feed.tokens.size, 1);
  must(save(t.owner, { feedTokenRef: 'op://Privat/Kurswerk/token' }));
  assert.equal(t.feed.tokens.size, 0, 'the literal token TILL stored is gone');
  const changes = t.store.db.prepare('SELECT new_json FROM settlement_source_change WHERE workspace_id = ? ORDER BY rowid').all(t.workspaceId).map((r) => JSON.parse(r.new_json));
  assert.equal(changes.at(-1).token, 'reference');
  assert.equal(bookContains(t.store, LITERAL), null);
});

// ================================================================================================
// 3. The security review: the address binding and the owner rule
// ================================================================================================

test('[INVARIANT binding-drop] an address change without a new token or reference drops a held reference', () => {
  // Guards source.ts saveSource dropToken/dropNow (a reference is dropped like a literal token).
  const t = refWorld({ 'op://Privat/Kurswerk/token': VAULT_TOKEN });
  must(save(t.owner, { feedTokenRef: 'op://Privat/Kurswerk/token' }));
  const moved = must(save(t.keeper, { baseUrl: OTHER }));
  assert.equal(moved.tokenDroppedUrlMoved, true);
  assert.deepEqual({ ...row(t) }, { token_ref: null, token_address: null, base_url: OTHER });
  // A feedPath move drops it too.
  must(save(t.owner, { baseUrl: OTHER, feedTokenRef: 'op://Privat/Kurswerk/token' }));
  must(save(t.keeper, { baseUrl: OTHER, feedPath: '/elsewhere' }));
  assert.equal(row(t).token_ref, null);
});

test('[INVARIANT binding-owner] a non-owner cannot keep a reference across an address change; the owner may, explicitly', () => {
  // Guards source.ts refuseRefForSeat: the held reference at ANOTHER address is the owner's to pass.
  const t = refWorld({ 'op://Privat/Kurswerk/token': VAULT_TOKEN });
  must(save(t.owner, { feedTokenRef: 'op://Privat/Kurswerk/token' }));
  const kept = refused(save(t.keeper, { baseUrl: OTHER, feedTokenRef: 'op://Privat/Kurswerk/token' }), 'secret_ref_owner_only');
  assert.equal(kept.capability, 'manage_agent_dial');
  assert.equal(row(t).base_url, BASE, 'nothing saved');
  // The same reference at the SAME address (a non-owner re-saving the source) is fine.
  must(save(t.keeper, { feedTokenRef: 'op://Privat/Kurswerk/token', fromDate: '2026-07-02' }));
  // The owner moves it on purpose: bound to the new address.
  must(save(t.owner, { baseUrl: OTHER, feedTokenRef: 'op://Privat/Kurswerk/token' }));
  assert.equal(row(t).token_address, `${OTHER}/api/accounting/till-settlement`);
});

test('[INVARIANT foreign-owner] a bookkeeper or an agent saving a foreign reference is refused; the owner saving one passes', () => {
  // Guards source.ts refuseRefForSeat (owner rule) and secretRef.ts settingOfRef (foreign Keychain service).
  const t = refWorld();
  on(t.owner, 'secrets.allow_keychain_other');
  on(t.owner, 'secrets.allow_env');
  for (const ref of ['op://Privat/Mail/password', 'keychain:mail.example/owner', 'env:AWS_SECRET_ACCESS_KEY', 'keychain:till-settlement-feed/stl-00aa11bb22cc33dd']) {
    refused(save(t.keeper, { feedTokenRef: ref }), 'secret_ref_owner_only', ref);
    const agent = save(t.agent, { feedTokenRef: ref });
    assert.equal(agent.ok, false, ref);
    assert.notEqual(agent.error, undefined);
  }
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_source').get().n, 0, 'nothing saved by either');
  must(save(t.owner, { feedTokenRef: 'op://Privat/Kurswerk/token' }));
  // By default a Keychain reference reaches only TILL's own service, the owner included.
  const t2 = refWorld();
  refused(save(t2.owner, { feedTokenRef: 'keychain:mail.example/owner' }), 'secret_ref_disabled');
});

test('[INVARIANT minted-hidden] a minted reference is hidden from a non-owner\'s view, shown to the owner', () => {
  // Guards source.ts sourceView shownRef.
  const t = refWorld();
  const minted = refused(save(t.agent), 'needs_secret');
  const ref = minted.feedTokenRef;
  assert.equal(isMintedReference(ref), true);
  const token = minted.pasteAt.path.split('/').at(-1);
  must(redeemSettlementPaste(t.owner, token, { secret: PASTED, nonce: pasteFormNonce(token) }));
  must(save(t.keeper, { feedTokenRef: ref }));
  const asKeeper = must(getSettlementSource(t.keeper, {})).sources[0];
  assert.deepEqual([asKeeper.tokenStored, asKeeper.tokenRef, asKeeper.tokenRefKind], [true, null, 'keychain']);
  const asAgent = must(getSettlementSource(t.agent, {})).sources[0];
  assert.equal(asAgent.tokenRef, null);
  assert.equal(must(getSettlementSource(t.owner, {})).sources[0].tokenRef, ref);
});

test('[INVARIANT one-address] no path sends a token to an address other than the one it was stored with', () => {
  // Guards source.ts assertTokenBound in preparePull AND fetchFeedDocument, and the paste binding.
  const t = refWorld({ 'op://Privat/Kurswerk/token': VAULT_TOKEN });
  setTemplate(t, t.owner);
  must(save(t.owner, { feedTokenRef: 'op://Privat/Kurswerk/token' }));
  // A row moved under the engine (any future writer that forgets the drop rule): refused, nothing fetched.
  t.store.db.prepare('UPDATE settlement_source SET base_url = ? WHERE workspace_id = ?').run(OTHER, t.workspaceId);
  refused(pull(t.owner), 'token_address_mismatch');
  // A reference without a binding (never written by the engine) is refused too.
  t.store.db.prepare('UPDATE settlement_source SET base_url = ?, token_address = NULL WHERE workspace_id = ?').run(BASE, t.workspaceId);
  refused(pull(t.owner), 'token_address_mismatch');
  assert.equal(t.feed.calls.length, 0, 'the feed was never called');
  assert.equal(t.sources.reads.length, 0, 'the vault was never read');
  // A pasted token is bound to the address its link was minted for: the agent's link names BASE, so a
  // non-owner may use the minted reference at BASE only.
  const minted = refused(save(t.agent), 'needs_secret');
  const token = minted.pasteAt.path.split('/').at(-1);
  must(redeemSettlementPaste(t.owner, token, { secret: PASTED, nonce: pasteFormNonce(token) }));
  refused(save(t.keeper, { baseUrl: OTHER, feedTokenRef: minted.feedTokenRef }), 'secret_ref_owner_only');
  must(save(t.keeper, { feedTokenRef: minted.feedTokenRef }));
  // Every fetch that ever happened went to BASE, with the token stored for BASE.
  t.feed.port.secretSources.op = { read: () => VAULT_TOKEN };
  pull(t.owner);
  for (const c of t.feed.calls) assert.equal(c.url.startsWith(`${BASE}/`), true, c.url);
});

// ================================================================================================
// 3b. The security review, second round: bindings are single-use, revocable, and never restored
// ================================================================================================

/** An agent's paste link, redeemed by the owner: the minted reference and its locator. */
function pasted(t, secret = PASTED, baseUrl = BASE) {
  const minted = refused(save(t.agent, { baseUrl }), 'needs_secret');
  const token = minted.pasteAt.path.split('/').at(-1);
  must(redeemSettlementPaste(t.owner, token, { secret, nonce: pasteFormNonce(token) }));
  return { ref: minted.feedTokenRef, locator: minted.feedTokenRef.split('/').at(-1) };
}

test('[INVARIANT binding-single-use] a cleared or replaced minted reference cannot be re-saved by a non-owner', () => {
  // Guards pasteSession.ts pastedLocatorBoundTo (consumed_at) and source.ts saveSource consumePasteBinding.
  const t = refWorld({ 'op://Privat/Kurswerk/token': VAULT_TOKEN });
  const first = pasted(t);
  must(save(t.keeper, { feedTokenRef: first.ref }));
  // Cleared by the owner: the bookkeeper may not bring it back.
  must(save(t.owner, { clearToken: true }));
  refused(save(t.keeper, { feedTokenRef: first.ref }), 'secret_ref_owner_only');
  // Replaced: likewise.
  const second = pasted(t);
  must(save(t.keeper, { feedTokenRef: second.ref }));
  must(save(t.owner, { feedTokenRef: 'op://Privat/Kurswerk/token' }));
  refused(save(t.keeper, { feedTokenRef: second.ref }), 'secret_ref_owner_only');
  // The first save consumed the binding: even before anything changed, a second save elsewhere is refused.
  const third = pasted(t);
  must(save(t.keeper, { feedTokenRef: third.ref }));
  must(save(t.keeper, { feedToken: undefined, baseUrl: OTHER }));
  refused(save(t.keeper, { baseUrl: BASE, feedTokenRef: third.ref }), 'secret_ref_owner_only');
});

test('[INVARIANT binding-stale] a minted reference redeemed longer ago than the bind window is refused for a non-owner', () => {
  const t = refWorld();
  const old = pasted(t);
  t.clock.at = new Date(Date.parse(NOW) + 61 * 60_000).toISOString();
  refused(save(t.keeper, { feedTokenRef: old.ref }), 'secret_ref_owner_only');
  // The owner may still name it explicitly.
  must(save(t.owner, { feedTokenRef: old.ref }));
});

test('[INVARIANT owned-item-deleted] the Keychain item of a paste is deleted through the port once the source stops naming it', () => {
  // Guards source.ts saveSource prevItem and redeemSettlementPaste oldItem.
  const t = refWorld({ 'op://Privat/Kurswerk/token': VAULT_TOKEN });
  const a = pasted(t);
  must(save(t.keeper, { feedTokenRef: a.ref }));
  assert.equal(t.feed.tokens.has(a.locator), true);
  must(save(t.owner, { feedTokenRef: 'op://Privat/Kurswerk/token' }));
  assert.equal(t.feed.tokens.has(a.locator), false, 'replaced by a foreign reference: deleted');
  const b = pasted(t);
  must(save(t.keeper, { feedTokenRef: b.ref }));
  must(save(t.keeper, { baseUrl: OTHER }));
  assert.equal(t.feed.tokens.has(b.locator), false, 'dropped by an address move: deleted');
  const c = pasted(t, LITERAL, OTHER);
  must(save(t.owner, { baseUrl: OTHER, feedTokenRef: c.ref }));
  must(save(t.owner, { baseUrl: OTHER, feedToken: VAULT_TOKEN }));
  assert.equal(t.feed.tokens.has(c.locator), false, 'replaced by a literal token: deleted');
  must(save(t.owner, { baseUrl: OTHER, clearToken: true }));
  assert.equal(t.feed.tokens.size, 0, 'cleared: nothing of TILL\'s own is left');
  // A person-minted paste replacing a literal token deletes the literal's item.
  must(save(t.owner, { baseUrl: OTHER, feedToken: LITERAL }));
  const literalItem = row(t).token_ref;
  const asked = must(save(t.owner, { baseUrl: OTHER, requestSecret: true }));
  const tok = asked.needsSecret.pasteAt.path.split('/').at(-1);
  must(redeemSettlementPaste(t.owner, tok, { secret: PASTED, nonce: pasteFormNonce(tok) }));
  assert.equal(t.feed.tokens.has(literalItem), false);
  assert.equal(t.feed.tokens.size, 1);
  // A foreign reference is never deleted (it is the owner's vault entry): the fake op port has no delete.
});

test('[INVARIANT restore-no-binding] a restored book carries no paste binding', async () => {
  // Guards portability.ts RESTORE_ROW_TRANSFORMS.secret_paste_session and pastedLocatorBoundTo's restored-copy filter.
  const { SqliteStore } = await import('../../dist/core/store/sqlite-store.js');
  const { sequenceIdGen } = await import('../../dist/core/ids.js');
  const { fixedClock } = await import('../../dist/core/clock.js');
  const { mintWorkspace } = await import('../api/support.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'till-secretrefs-restore-'));
  try {
    const clock = fixedClock(NOW);
    const store = new SqliteStore({ location: join(dir, 'book.sqlite'), clock });
    const ids = sequenceIdGen();
    const sources = fakeSources();
    const feed = memoryFeed(sources, serveFor(PASTED));
    const deps = { store, clock, ids, actor: 'studio', backupDir: join(dir, 'backups'), settlementFeed: feed.port, supportDir: SUPPORT_DIR };
    const { workspaceId } = mintWorkspace(deps);
    const agent = makeContext(store, { workspaceId, actor: 'agent', clock, ids, settlementFeed: feed.port });
    const owner = makeContext(store, { workspaceId, actor: 'studio', clock, ids, settlementFeed: feed.port });
    const minted = refused(save(agent), 'needs_secret');
    const tok = minted.pasteAt.path.split('/').at(-1);
    must(redeemSettlementPaste(owner, tok, { secret: PASTED, nonce: pasteFormNonce(tok) }));
    must(save(owner, { feedTokenRef: minted.feedTokenRef }));
    const locator = minted.feedTokenRef.split('/').at(-1);
    const bkp = getAction('create_backup').run(deps, { workspaceId, idempotencyKey: 'bk' });
    assert.equal(bkp.ok, true, JSON.stringify(bkp).slice(0, 300));
    const restored = getAction('restore_backup').run({ ...deps, embedder: /** @type {true} */ (true) }, { source: bkp.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true });
    assert.equal(restored.ok, true, JSON.stringify(restored).slice(0, 300));
    // [third round] A restore nulls the source's reference and its binding: the copy pulls nothing.
    const src = store.db.prepare('SELECT token_ref, token_address FROM settlement_source WHERE workspace_id = ?').get(restored.workspaceId);
    assert.deepEqual({ ...src }, { token_ref: null, token_address: null });
    assert.equal(feed.tokens.get(locator), PASTED, 'the original book item is untouched');
    const copy = store.db.prepare('SELECT token_hash, locator, consumed_at FROM secret_paste_session WHERE workspace_id = ?').get(restored.workspaceId);
    assert.match(copy.token_hash, /^restored-copy:/);
    assert.equal(copy.locator.startsWith('stl-'), false, 'the restored row points at no Keychain item');
    assert.notEqual(copy.consumed_at, null);
    // A non-owner in the restored books cannot name the original's pasted token.
    const keeper = makeContext(store, { workspaceId: restored.workspaceId, actor: 'studio', clock, ids, settlementFeed: feed.port, capabilities: bookkeeper });
    refused(save(keeper, { feedTokenRef: minted.feedTokenRef }), 'secret_ref_disabled');
    // And even a restored row whose locator survived is ignored for its restored-copy hash.
    store.db.prepare("UPDATE secret_paste_session SET locator = ?, consumed_at = NULL WHERE workspace_id = ?").run(minted.feedTokenRef.split('/').at(-1), restored.workspaceId);
    refused(save(keeper, { feedTokenRef: minted.feedTokenRef }), 'secret_ref_disabled');
    // [third round] The restored books' owner may name the original's item explicitly, but replacing it there
    // never deletes it: the item belongs to the books whose own paste session minted it.
    const copyOwner = makeContext(store, { workspaceId: restored.workspaceId, actor: 'studio', clock, ids, settlementFeed: feed.port });
    refused(save(copyOwner, { feedTokenRef: minted.feedTokenRef }), 'secret_ref_disabled', 'another book item: gated (critic F3)');
    must(settingsSet(copyOwner, { key: 'secrets.allow_keychain_other', value: 'on', reason: 'Testfall', idempotencyKey: 'ko' }));
    must(save(copyOwner, { feedTokenRef: minted.feedTokenRef }));
    must(save(copyOwner, { feedTokenRef: 'op://Privat/Kopie/token' }));
    must(save(copyOwner, { baseUrl: OTHER }));
    assert.equal(feed.tokens.get(locator), PASTED, 'a restored reference is never deleted by the copy');
    // The original books still own and delete it when they stop naming it.
    must(save(owner, { clearToken: true }));
    assert.equal(feed.tokens.has(locator), false);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[INVARIANT cross-book-delete] a minted reference from another book is never deleted when this book replaces it', () => {
  // Guards source.ts deletableItemOf and pasteSession.ts pasteItemOwnedHere.
  const a = refWorld();
  const b = refWorld({}, VAULT_TOKEN, { sources: a.sources, feed: a.feed });
  const fromA = pasted(a);
  // Book A's item is another book's to B (critic F3): gated like another Keychain entry, then the owner only.
  refused(save(b.owner, { feedTokenRef: fromA.ref }), 'secret_ref_disabled');
  on(b.owner, 'secrets.allow_keychain_other');
  refused(save(b.keeper, { feedTokenRef: fromA.ref }), 'secret_ref_owner_only');
  must(save(b.owner, { feedTokenRef: fromA.ref }));
  must(save(b.owner, { clearToken: true }));
  assert.equal(a.feed.tokens.get(fromA.locator), PASTED, 'B cleared it: the item of A stays');
  must(save(b.owner, { feedTokenRef: fromA.ref }));
  must(save(b.owner, { feedTokenRef: 'op://Privat/B/token' }));
  assert.equal(a.feed.tokens.get(fromA.locator), PASTED, 'B replaced it: the item of A stays');
  // A bookkeeper of B cannot name A's item at all (no binding in B).
  refused(save(b.keeper, { feedTokenRef: fromA.ref }), 'secret_ref_owner_only');
});

test('[INVARIANT agent-self-paste] an agent that POSTs to its own paste link fills only an unbound item; a person saves it', async () => {
  // Guards source.ts redeemSettlementPaste (attach only for a person-minted link) and the governed-seat refusal.
  const t = refWorld({}, PASTED);
  const http = await listen(t);
  try {
    const minted = refused(save(t.agent), 'needs_secret');
    const token = minted.pasteAt.path.split('/').at(-1);
    // The agent posts itself (it holds the URL): the item is filled, nothing else happens.
    const self = await http.post(minted.pasteAt.path, { secret: LITERAL, nonce: pasteFormNonce(token) });
    assert.equal(self.status, 200);
    assert.match(self.text, /erst, wenn du die Quelle damit speicherst/);
    assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_source').get().n, 0, 'no source was touched');
    // The agent can never put that reference on a source itself: run as the agent it is refused human_only, and
    // over MCP (D213 R9) it becomes a Vorschlag a person approves; nothing is saved by the agent's call.
    refused(save(t.agent, { feedTokenRef: minted.feedTokenRef }), 'human_only');
    const deps = { store: t.store, clock: t.clock, ids: t.ids, actor: 'agent', settlementFeed: t.feed.port, supportDir: SUPPORT_DIR };
    const viaMcp = JSON.parse(callTool(deps, 'set_settlement_source', { workspaceId: t.workspaceId, system: SYSTEM, processor: PROCESSOR, baseUrl: BASE, fromDate: '2026-07-01', feedTokenRef: minted.feedTokenRef, idempotencyKey: 'self' }).content[0].text);
    assert.equal(viaMcp.drafted, true, JSON.stringify(viaMcp));
    assert.equal(viaMcp.dialCapability, 'post');
    assert.equal(row(t), undefined);
    // A person's link (requestSecret from a person's seat) is the one a paste attaches by itself.
    const asked = must(save(t.keeper, { requestSecret: true }));
    const tok2 = asked.needsSecret.pasteAt.path.split('/').at(-1);
    const personPost = await http.post(asked.needsSecret.pasteAt.path, { secret: PASTED, nonce: pasteFormNonce(tok2) });
    assert.equal(personPost.status, 200);
    assert.match(personPost.text, /Fenster schliessen/);
    assert.equal(row(t).token_ref, asked.needsSecret.feedTokenRef);
  } finally {
    await http.close();
  }
});

// ================================================================================================
// 4. The agent: literal tokens refused, needs_secret instead, nothing in any table
// ================================================================================================

test('[INVARIANT agent-literal] an agent passing a literal token is refused secret_as_argument and the token is in no table', () => {
  // Guards source.ts refuseLiteralToken (first) and secretArgs.ts stripping in the trace and argument identity.
  const t = refWorld();
  const deps = { store: t.store, clock: t.clock, ids: t.ids, actor: 'agent', settlementFeed: t.feed.port, supportDir: SUPPORT_DIR };
  const args = { workspaceId: t.workspaceId, system: SYSTEM, processor: PROCESSOR, baseUrl: BASE, fromDate: '2026-07-01', feedToken: LITERAL, idempotencyKey: 'ag-lit' };
  const viaMcp = runGoverned(deps, getAction('set_settlement_source'), args);
  refused(viaMcp, 'secret_as_argument');
  assert.equal(viaMcp.useInstead, 'feedTokenRef');
  const viaRest = handleRest('set_settlement_source', { ...args, idempotencyKey: 'ag-lit-rest' }, deps).body;
  assert.equal(viaRest.error, 'secret_as_argument');
  const nested = runGoverned(deps, getAction('call_tool'), { workspaceId: t.workspaceId, name: 'set_settlement_source', args: { ...args, idempotencyKey: 'ag-lit-nested' } });
  assert.equal(nested.ok, false);
  for (const r of [viaMcp, viaRest, nested]) assert.equal(JSON.stringify(r).includes(LITERAL), false, 'never echoed');
  assert.equal(t.feed.tokens.size, 0, 'nothing stored');
  assert.equal(bookContains(t.store, LITERAL), null, 'no table holds the token: not the trace, not the argument identity');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(t.workspaceId).n, 0, 'no Vorschlag');
});

test('an agent without a token is answered needs_secret: a one-time paste path and the reference it will resolve to, nothing saved', () => {
  const t = refWorld();
  const deps = { store: t.store, clock: t.clock, ids: t.ids, actor: 'agent', settlementFeed: t.feed.port, supportDir: SUPPORT_DIR };
  const args = { workspaceId: t.workspaceId, system: SYSTEM, processor: PROCESSOR, baseUrl: BASE, fromDate: '2026-07-01', idempotencyKey: 'ag-need' };
  const a = runGoverned(deps, getAction('set_settlement_source'), args);
  refused(a, 'needs_secret');
  assert.equal(isMintedReference(a.feedTokenRef), true);
  assert.match(a.pasteAt.path, new RegExp(`^/till-secret/${encodeURIComponent(t.workspaceId)}/[A-Za-z0-9_-]{43}$`));
  assert.equal(a.pasteAt.url, null, 'no Studio runs in the suite: no URL, and the hint says to start one');
  assert.match(a.pasteAt.hint, /till up/);
  assert.equal(a.elicitation.mode, 'url');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_source').get().n, 0);
  // The URL token is stored hashed only.
  assert.equal(bookContains(t.store, a.pasteAt.path.split('/').at(-1)), null, 'the URL token is in no table');
  // The REST door answers the same shape (a fresh link each time).
  const b = handleRest('set_settlement_source', { ...args, idempotencyKey: 'ag-need-2' }, deps).body;
  assert.equal(b.error, 'needs_secret');
  assert.deepEqual(Object.keys(b.pasteAt).sort(), Object.keys(a.pasteAt).sort());
  // A reference from an agent: a Vorschlag a person approves (D213 R9), nothing saved; the paste page off: human_only.
  const drafted = runGoverned(deps, getAction('set_settlement_source'), { ...args, feedTokenRef: a.feedTokenRef, idempotencyKey: 'ag-ref' });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_source').get().n, 0);
  must(settingsSet(t.owner, { key: 'secrets.paste_page', value: 'off', reason: 'Testfall', idempotencyKey: 'pp-off' }));
  refused(runGoverned(deps, getAction('set_settlement_source'), { ...args, idempotencyKey: 'ag-off' }), 'human_only');
});

test('both doors answer a person\'s reference save the same', () => {
  const t = refWorld();
  const deps = { store: t.store, clock: t.clock, ids: t.ids, actor: 'studio', settlementFeed: t.feed.port, supportDir: SUPPORT_DIR };
  const input = { workspaceId: t.workspaceId, system: SYSTEM, processor: PROCESSOR, baseUrl: BASE, fromDate: '2026-07-01', feedTokenRef: 'op://Privat/Kurswerk/token', idempotencyKey: 'both' };
  const mcp = (args) => JSON.parse(callTool(deps, 'set_settlement_source', args).content[0].text);
  const viaMcp = mcp(input);
  const viaRest = handleRest('set_settlement_source', input, deps).body;
  assert.equal(viaMcp.ok, true, JSON.stringify(viaMcp));
  assert.deepEqual(viaRest, viaMcp, 'the replay through REST is the same answer');
  for (const ref of ['env:A$B', 'env:KURSWERK_TOKEN', 'keychain:mail.example/owner']) {
    const bad = { ...input, feedTokenRef: ref, idempotencyKey: 'both-' + ref };
    const a = mcp(bad);
    assert.equal(a.ok, false, ref);
    assert.deepEqual(handleRest('set_settlement_source', bad, deps).body, a, ref);
  }
});

// ================================================================================================
// 5. The paste page over real HTTP (a loopback listener, the in-memory store)
// ================================================================================================

async function listen(t, actor = 'agent') {
  const deps = { store: t.store, clock: t.clock, ids: t.ids, actor, settlementFeed: t.feed.port, supportDir: SUPPORT_DIR };
  const router = createLocalHttpRouter(deps, { rest: true, studioKey: 'suite-studio-key' });
  const server = createServer((req, res) => {
    router.handle(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (method, path, { body, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      });
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  const origin = `http://127.0.0.1:${port}`;
  const post = (path, form, headers = {}) =>
    call('POST', path, { body: new URLSearchParams(form).toString(), headers: { origin, 'content-type': 'application/x-www-form-urlencoded', ...headers } });
  return { call, post, origin, close: () => new Promise((r) => server.close(r)) };
}

test('[INVARIANT paste-once] the paste link works once, expires, is bound to its workspace, and writes only through the fake Keychain', async () => {
  // Guards pasteSession.ts (hash lookup per workspace, the claim, the expiry) and paste-face.ts.
  const t = refWorld({}, PASTED);
  const http = await listen(t);
  try {
    const minted = refused(save(t.agent), 'needs_secret');
    const path = minted.pasteAt.path;
    const token = path.split('/').at(-1);
    // The page: 200, a strict CSP, no external reference, no script.
    const page = await http.call('GET', path);
    assert.equal(page.status, 200);
    assert.equal(page.headers['content-security-policy'], PASTE_CSP);
    assert.match(PASTE_CSP, /default-src 'none'/);
    assert.match(PASTE_CSP, /frame-ancestors 'none'/);
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    assert.equal(page.headers['cache-control'], 'no-store');
    for (const forbidden of ['<script', 'src=', 'href=', 'url(', '@import', 'http://', 'https://']) {
      assert.equal(page.text.toLowerCase().includes(forbidden), false, `the page has no ${forbidden}`);
    }
    assert.match(page.text, /kurswerk\.example/, 'the page names the address the token is for');
    assert.match(page.text, /lang="de-CH"/);
    // Bound to the workspace: the same token under another workspace id is unknown.
    assert.equal((await http.call('GET', path.replace(encodeURIComponent(t.workspaceId), 'ws_other'))).status, 404);
    assert.equal((await http.call('GET', '/till-secret/x/y')).status, 404);
    // CSRF: a foreign Origin is stopped by the guard, a missing one and a cross-site fetch by the face, a
    // form without the page's nonce by the engine.
    assert.equal((await http.post(path, { secret: PASTED, nonce: pasteFormNonce(token) }, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await http.call('POST', path, { body: `secret=${PASTED}`, headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 403);
    assert.equal((await http.post(path, { secret: PASTED, nonce: pasteFormNonce(token) }, { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await http.post(path, { secret: PASTED, nonce: 'wrong' })).status, 403);
    assert.equal((await http.post(path, { secret: PASTED, nonce: pasteFormNonce(token) }, { 'content-type': 'text/plain' })).status, 403);
    // A value of the wrong shape: refused, the link stays open, nothing stored, never echoed.
    const typo = await http.post(path, { secret: 'too short', nonce: pasteFormNonce(token) });
    assert.equal(typo.status, 422);
    assert.equal(typo.text.includes('too short'), false);
    assert.equal(t.feed.tokens.size, 0);
    // The paste: stored through the fake Keychain under the minted locator.
    const done = await http.post(path, { secret: PASTED, nonce: pasteFormNonce(token) });
    assert.equal(done.status, 200, done.text);
    assert.equal(done.text.includes(PASTED), false, 'the answer never holds the token');
    assert.deepEqual([...t.feed.tokens.entries()], [[minted.feedTokenRef.split('/').at(-1), PASTED]]);
    assert.equal(bookContains(t.store, PASTED), null, 'the token is in no table');
    // A replay: refused, gone.
    assert.equal((await http.post(path, { secret: LITERAL, nonce: pasteFormNonce(token) })).status, 410);
    assert.equal((await http.call('GET', path)).status, 410);
    assert.equal(t.feed.tokens.get(minted.feedTokenRef.split('/').at(-1)), PASTED, 'the replay changed nothing');
    // An agent-minted link never touched a source.
    assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_source').get().n, 0);
    // The person saves the reference (a bookkeeper may: it is the paste for this source at this address), and
    // the pull sends the pasted token to that address.
    must(save(t.keeper, { feedTokenRef: minted.feedTokenRef }));
    setTemplate(t, t.owner);
    must(pull(t.owner));
    assert.equal(t.feed.calls.at(-1).token, PASTED);
    assert.equal(t.feed.calls.at(-1).url.startsWith(BASE), true);
    // Expiry: a fresh link, the clock moved past it.
    const later = refused(save(t.agent), 'needs_secret');
    t.clock.at = new Date(Date.parse(NOW) + 11 * 60_000).toISOString();
    assert.equal((await http.call('GET', later.pasteAt.path)).status, 410);
    assert.equal((await http.post(later.pasteAt.path, { secret: LITERAL, nonce: pasteFormNonce(later.pasteAt.path.split('/').at(-1)) })).status, 410);
  } finally {
    await http.close();
  }
});

test('a person asking for a paste link saves the source; the paste records the reference on it while the address holds', () => {
  const t = refWorld({}, PASTED);
  const saved = must(save(t.keeper, { requestSecret: true }));
  assert.equal(isMintedReference(saved.needsSecret.feedTokenRef), true);
  assert.equal(row(t).token_ref, null, 'nothing before the paste');
  const token = saved.needsSecret.pasteAt.path.split('/').at(-1);
  const done = must(redeemSettlementPaste(t.owner, token, { secret: PASTED, nonce: pasteFormNonce(token) }));
  assert.equal(done.attached, true);
  assert.deepEqual({ ...row(t) }, { token_ref: saved.needsSecret.feedTokenRef, token_address: `${BASE}/api/accounting/till-settlement`, base_url: BASE });
  const last = JSON.parse(t.store.db.prepare('SELECT new_json FROM settlement_source_change WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1').get(t.workspaceId).new_json);
  assert.deepEqual([last.token, last.via], ['pasted', 'paste_page']);
  setTemplate(t, t.owner);
  must(pull(t.owner));
  assert.equal(t.feed.calls.at(-1).token, PASTED);
  // A link whose source moved before the paste stores the token but never attaches it to the new address.
  const second = must(save(t.owner, { requestSecret: true, idempotencyKey: 'second' }));
  must(save(t.owner, { baseUrl: OTHER }));
  const tok2 = second.needsSecret.pasteAt.path.split('/').at(-1);
  const moved = must(redeemSettlementPaste(t.owner, tok2, { secret: LITERAL, nonce: pasteFormNonce(tok2) }));
  assert.deepEqual([moved.attached, moved.attachSkipped], [false, 'address_moved']);
  assert.equal(row(t).token_ref, null);
  // A request together with a token is contradictory.
  refused(save(t.owner, { requestSecret: true, feedToken: LITERAL }), 'invalid_input');
});

test('the form renders the nonce and nothing external', () => {
  const html = pasteFormHtml({ system: '<Kurswerk>', processor: 'Zahlfix', address: 'https://kurswerk.example/api/accounting/till-settlement', askedBy: 'agent', savedMatches: true }, 'A'.repeat(43));
  assert.match(html, /name="nonce" value="[0-9a-f]{32}"/);
  assert.equal(html.includes('<Kurswerk>'), false, 'escaped');
  assert.equal(/https?:|src=|href=|<script/i.test(html), false);
});

test('the grammar reads every kind into its parts', () => {
  assert.deepEqual(parseSecretRef('keychain:till-settlement-feed/stl-0123456789abcdef'), { kind: 'keychain', service: 'till-settlement-feed', account: 'stl-0123456789abcdef' });
  assert.deepEqual(parseSecretRef('op://Privat/Kurswerk Feed/Abschnitt/token'), { kind: 'op', reference: 'op://Privat/Kurswerk Feed/Abschnitt/token' });
  assert.deepEqual(parseSecretRef('env:KURSWERK_TOKEN'), { kind: 'env', name: 'KURSWERK_TOKEN' });
  assert.deepEqual(parseSecretRef('dotenv:/Users/muster/Application Support/kw.env#KW_TOKEN'), { kind: 'dotenv', path: '/Users/muster/Application Support/kw.env', key: 'KW_TOKEN' });
});

// ================================================================================================
// 6. The non-author critic of R2 (FAIL at 53f5dbe77): F1 to F6 and the surviving mutations
// ================================================================================================

test('[INVARIANT F1 token-in-ref-field] an agent passing the raw token as feedTokenRef leaves it in no table, on every door', () => {
  // Guards secretArgs.ts REFERENCE_FIELD_NAMES in stripSecretsDeep (the trace, idempotency_args) and
  // argsIdentity.ts withoutSecrets; grammar.ts refuses it without echoing it.
  const t = refWorld();
  const deps = { store: t.store, clock: t.clock, ids: t.ids, actor: 'agent', settlementFeed: t.feed.port, supportDir: SUPPORT_DIR };
  const args = { workspaceId: t.workspaceId, system: SYSTEM, processor: PROCESSOR, baseUrl: BASE, fromDate: '2026-07-01', feedTokenRef: LITERAL };
  const answers = [
    runGoverned(deps, getAction('set_settlement_source'), { ...args, idempotencyKey: 'f1-mcp' }),
    JSON.parse(callTool(deps, 'set_settlement_source', { ...args, idempotencyKey: 'f1-tool' }).content[0].text),
    handleRest('set_settlement_source', { ...args, idempotencyKey: 'f1-rest' }, deps).body,
    runGoverned(deps, getAction('call_tool'), { workspaceId: t.workspaceId, name: 'set_settlement_source', args: { ...args, idempotencyKey: 'f1-nested' } }),
    // A person makes the same mistake: refused, and not recorded either.
    setSettlementSource(t.owner, { ...args, idempotencyKey: 'f1-person' }),
  ];
  for (const a of answers) {
    assert.equal(a.ok, false);
    assert.equal(JSON.stringify(a).includes(LITERAL), false, 'never echoed');
  }
  assert.equal(bookContains(t.store, LITERAL), null, 'no table holds the token: not agent_call.args_json, not idempotency_args');
  const traced = t.store.db.prepare("SELECT args_json FROM agent_call WHERE workspace_id = ? AND verb = 'set_settlement_source'").all(t.workspaceId);
  assert.ok(traced.length >= 2, 'the calls were traced');
  for (const r of traced) assert.equal(JSON.parse(r.args_json).feedTokenRefOmitted, 'not_a_reference');
  // A real reference IS kept in the trace (it is not a secret). D213 R9: the agent's call with it is a Vorschlag; run
  // as the agent the engine refuses human_only, and that answer does not echo the reference.
  const withRef = runGoverned(deps, getAction('set_settlement_source'), { ...args, feedTokenRef: 'keychain:till-settlement-feed/stl-0123456789abcdef', idempotencyKey: 'f1-ref' });
  assert.equal(withRef.drafted, true, JSON.stringify(withRef));
  const ran = setSettlementSource(t.agent, { ...args, feedTokenRef: 'keychain:till-settlement-feed/stl-0123456789abcdef', idempotencyKey: 'f1-ref-engine' });
  refused(ran, 'human_only');
  assert.equal(JSON.stringify(ran).includes('stl-0123456789abcdef'), false, 'the human_only answer does not echo the reference');
  const kept = t.store.db.prepare("SELECT args_json FROM agent_call WHERE workspace_id = ? AND args_json LIKE '%stl-0123456789abcdef%'").all(t.workspaceId);
  assert.equal(kept.length, 1, 'a well-formed reference stays in the trace');
  // The argument identity (idempotency_args) never hashes a raw token in a reference field: two different raw
  // tokens give the same identity, so a stored hash is no offline guessing oracle; a real reference is hashed.
  const idOf = (v) => verbArgsIdentity('set_settlement_source', { system: SYSTEM, feedTokenRef: v });
  assert.deepEqual(idOf(LITERAL), idOf(PASTED), 'the raw value is not part of the identity');
  assert.equal('feedTokenRef' in idOf(LITERAL).fieldHashes, false);
  assert.notDeepEqual(idOf('env:KURSWERK_A'), idOf('env:KURSWERK_B'), 'a reference is');
});

test('[INVARIANT F2 page-address] the page shows the full feed address and who asked, warns off the saved address; an agent link only for the saved address', async () => {
  // Guards source.ts describeSettlementPaste / paste-face.ts pasteFormHtml, and prepareSetSource paste_address_mismatch.
  const t = refWorld();
  const http = await listen(t);
  try {
    // No source yet: the agent may ask, and the page warns that no address is saved.
    const first = refused(save(t.agent, { feedPath: '/feeds/till' }), 'needs_secret');
    const page = await http.call('GET', first.pasteAt.path);
    assert.match(page.text, /class="addr">kurswerk\.example\/feeds\/till</, 'the full address, host and path');
    assert.match(page.text, /Angefragt von: einem Agenten/);
    assert.match(page.text, /noch keine Adresse gespeichert/);
    // A person saves the address: an agent's link for ANOTHER address is refused, for the saved one shown plainly.
    must(save(t.keeper, { feedPath: '/feeds/till' }));
    refused(save(t.agent, { baseUrl: OTHER, feedPath: '/feeds/till' }), 'paste_address_mismatch');
    refused(save(t.agent, { feedPath: '/feeds/other' }), 'paste_address_mismatch');
    const good = refused(save(t.agent, {}), 'needs_secret', 'the saved path is kept when none is given');
    const shown = await http.call('GET', good.pasteAt.path);
    assert.equal(/class="warn"/.test(shown.text), false, 'no warning at the saved address');
    // A person's link is named as a person's; the source moved after the link: warned.
    const asked = must(save(t.keeper, { requestSecret: true, feedPath: '/feeds/till' }));
    t.store.db.prepare('UPDATE settlement_source SET feed_path = ? WHERE workspace_id = ?').run('/feeds/moved', t.workspaceId);
    const moved = await http.call('GET', asked.needsSecret.pasteAt.path);
    assert.match(moved.text, /Angefragt von: einer Person/);
    assert.match(moved.text, /nicht die gespeicherte Adresse/);
  } finally {
    await http.close();
  }
});

test('[INVARIANT F4 replay-view] an idempotent replay shows the source as the REPLAYING seat may see it', () => {
  // Guards source.ts setSettlementSource `replayed` (sourceView recomputed).
  const t = refWorld();
  const { ref } = pasted(t);
  const input = { feedTokenRef: ref, idempotencyKey: 'f4' };
  assert.equal(must(save(t.owner, input)).source.tokenRef, ref, 'the owner sees it');
  const replay = must(save(t.keeper, input));
  assert.equal(replay.source.tokenRef, null, 'the bookkeeper replaying the same key never sees it');
});

test('[INVARIANT F5 shared-item] clearing one source never deletes a Keychain item another source still names', () => {
  // Guards source.ts deletableItemOf (the other-source check).
  const t = refWorld();
  const { ref, locator } = pasted(t);
  must(save(t.owner, { feedTokenRef: ref }));
  must(setSettlementSource(t.owner, { system: SYSTEM, processor: 'Zweitfix', baseUrl: BASE, fromDate: '2026-07-01', feedTokenRef: ref, idempotencyKey: 'f5-b' }));
  must(save(t.owner, { clearToken: true }));
  assert.equal(t.feed.tokens.get(locator), PASTED, 'the second source still names it');
  must(setSettlementSource(t.owner, { system: SYSTEM, processor: 'Zweitfix', baseUrl: BASE, fromDate: '2026-07-01', clearToken: true, idempotencyKey: 'f5-c' }));
  assert.equal(t.feed.tokens.has(locator), false, 'the last source let go: deleted');
});

test('[INVARIANT F6 person-link-stays] an agent link never closes a person\'s open link; a newer link closes an older one of its kind (M47)', () => {
  // Guards pasteSession.ts mintPasteSession supersede (attach = 0 for an agent's).
  const t = refWorld();
  const tok = (p) => p.split('/').at(-1);
  const asked = must(save(t.keeper, { requestSecret: true }));
  const agentOld = refused(save(t.agent), 'needs_secret');
  const agentNew = refused(save(t.agent), 'needs_secret');
  // M47: the newer agent link closed the older one.
  refused(redeemSettlementPaste(t.owner, tok(agentOld.pasteAt.path), { secret: LITERAL, nonce: pasteFormNonce(tok(agentOld.pasteAt.path)) }), 'paste_link_expired');
  // F6: the person's link is still open, and attaches.
  const p = asked.needsSecret.pasteAt.path;
  assert.equal(must(redeemSettlementPaste(t.owner, tok(p), { secret: PASTED, nonce: pasteFormNonce(tok(p)) })).attached, true);
  must(redeemSettlementPaste(t.owner, tok(agentNew.pasteAt.path), { secret: VAULT_TOKEN, nonce: pasteFormNonce(tok(agentNew.pasteAt.path)) }));
  // A person's newer link closes an agent's open one.
  const a3 = refused(save(t.agent), 'needs_secret');
  must(save(t.keeper, { requestSecret: true, idempotencyKey: 'again' }));
  refused(redeemSettlementPaste(t.owner, tok(a3.pasteAt.path), { secret: LITERAL, nonce: pasteFormNonce(tok(a3.pasteAt.path)) }), 'paste_link_expired');
});

test('[INVARIANT M24 agent-paste-saved-source] an agent paste into a SAVED source changes nothing on it', () => {
  // Guards source.ts redeemSettlementPaste `row.attach !== 1` (an agent-minted link never attaches).
  const t = refWorld();
  must(save(t.keeper, {}));
  const minted = refused(save(t.agent), 'needs_secret');
  const token = minted.pasteAt.path.split('/').at(-1);
  const done = must(redeemSettlementPaste(t.owner, token, { secret: LITERAL, nonce: pasteFormNonce(token) }));
  assert.equal(done.attached, false);
  assert.deepEqual({ ...row(t) }, { token_ref: null, token_address: null, base_url: BASE }, 'the saved source names no token');
});

test('[INVARIANT M11 binding-path] a binding is to the feed PATH too: another path is the owner\'s, and a moved path never attaches', () => {
  // Guards source.ts refuseRefForSeat (bound.feed_path) and redeemSettlementPaste (existing.feed_path).
  const t = refWorld();
  const { ref } = pasted(t);
  refused(save(t.keeper, { feedPath: '/elsewhere', feedTokenRef: ref }), 'secret_ref_owner_only');
  must(save(t.keeper, { feedTokenRef: ref }));
  const asked = must(save(t.owner, { requestSecret: true, idempotencyKey: 'm11' }));
  must(save(t.owner, { feedPath: '/elsewhere' }));
  const tok = asked.needsSecret.pasteAt.path.split('/').at(-1);
  const r = must(redeemSettlementPaste(t.owner, tok, { secret: VAULT_TOKEN, nonce: pasteFormNonce(tok) }));
  assert.deepEqual([r.attached, r.attachSkipped], [false, 'address_moved']);
});

test('[INVARIANT M09 never-pasted] a link nobody redeemed is no binding', () => {
  // Guards pasteSession.ts pastedLocatorBoundTo `used_at IS NOT NULL AND used_at >= ?`.
  const t = refWorld();
  const minted = refused(save(t.agent), 'needs_secret');
  refused(save(t.keeper, { feedTokenRef: minted.feedTokenRef }), 'secret_ref_owner_only');
});

test('[INVARIANT M18 five-bad-pastes] five bad pastes close the link; the page and the write both refuse it', () => {
  // Guards pasteSession.ts pasteSessionState (attempts) and the claim's `attempts < ?`.
  const t = refWorld();
  const minted = refused(save(t.agent), 'needs_secret');
  const token = minted.pasteAt.path.split('/').at(-1);
  for (let i = 0; i < 5; i += 1) {
    const bad = refused(redeemSettlementPaste(t.owner, token, { secret: 'kurz', nonce: pasteFormNonce(token) }), 'invalid_input');
    assert.equal(bad.attemptsLeft, 4 - i);
  }
  refused(describeSettlementPaste(t.owner, token), 'paste_link_used');
  refused(redeemSettlementPaste(t.owner, token, { secret: PASTED, nonce: pasteFormNonce(token) }), 'paste_link_used');
  assert.equal(t.feed.tokens.size, 0);
});

test('[INVARIANT M49 binding-workspace] a binding is looked up in the saving workspace only', async () => {
  // Guards pasteSession.ts pastedLocatorBoundTo `workspace_id = ?`: book B holds an UNREDEEMED session with the
  // same locator (so B "owns" it for the F3 gate) while only book A redeemed it.
  const { secondWorkspace } = await import('../banking/bank-inbox-support.mjs');
  const a = refWorld();
  const { ref, locator } = pasted(a);
  const b = secondWorkspace(a);
  const keeperB = makeContext(a.store, { workspaceId: b.workspaceId, actor: 'user_1', clock: a.clock, ids: a.ids, settlementFeed: a.feed.port, capabilities: bookkeeper });
  a.store.db
    .prepare(
      `INSERT INTO secret_paste_session (id, workspace_id, token_hash, purpose, source_system, source_processor, base_url, feed_path, locator, attach, created_by, created_at, expires_at)
       VALUES ('paste_b', ?, 'hash-b', 'settlement_feed', ?, ?, ?, NULL, ?, 0, 'agent', ?, ?)`,
    )
    .run(b.workspaceId, SYSTEM, PROCESSOR, BASE, locator, NOW, NOW);
  refused(save(keeperB, { feedTokenRef: ref }), 'secret_ref_owner_only');
});

test('[INVARIANT M39 locator-tripwire] a new column named like a locator is flagged until it is classified', async () => {
  // Guards landscape/secrets.ts SECRET_NAME_PATTERNS (the locator pattern) and the curated secret_paste_session.locator.
  const { findUnclassifiedSecretColumns } = await import('../../dist/core/landscape/secrets.js');
  const t = refWorld();
  assert.deepEqual(findUnclassifiedSecretColumns(t.store.db), []);
  t.store.db.exec('ALTER TABLE settlement_pull ADD COLUMN item_locator TEXT');
  assert.deepEqual(findUnclassifiedSecretColumns(t.store.db), ['settlement_pull.item_locator']);
});

test('[INVARIANT F3 history-floor] a restore floors TILL locators in the source change history', async () => {
  // Guards portability.ts RESTORE_ROW_TRANSFORMS.settlement_source_change (floorTokenRefJson).
  const { SqliteStore } = await import('../../dist/core/store/sqlite-store.js');
  const { sequenceIdGen } = await import('../../dist/core/ids.js');
  const { fixedClock } = await import('../../dist/core/clock.js');
  const { mintWorkspace } = await import('../api/support.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'till-secretrefs-history-'));
  try {
    const clock = fixedClock(NOW);
    const store = new SqliteStore({ location: join(dir, 'book.sqlite'), clock });
    const ids = sequenceIdGen();
    const feed = memoryFeed(fakeSources(), serveFor(PASTED));
    const deps = { store, clock, ids, actor: 'studio', backupDir: join(dir, 'backups'), settlementFeed: feed.port, supportDir: SUPPORT_DIR };
    const { workspaceId } = mintWorkspace(deps);
    const owner = makeContext(store, { workspaceId, actor: 'studio', clock, ids, settlementFeed: feed.port });
    must(save(owner, { feedToken: LITERAL }));
    must(save(owner, { feedTokenRef: 'op://Privat/Kurswerk/token' }));
    const refs = store.db.prepare('SELECT new_json FROM settlement_source_change WHERE workspace_id = ?').all(workspaceId).map((r) => JSON.parse(r.new_json).tokenRef);
    assert.ok(refs.some((l) => /^stl-/.test(l)), 'the original history names its locator');
    const bkp = getAction('create_backup').run(deps, { workspaceId, idempotencyKey: 'bk' });
    const restored = getAction('restore_backup').run({ ...deps, embedder: /** @type {true} */ (true) }, { source: bkp.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true });
    assert.equal(restored.ok, true, JSON.stringify(restored).slice(0, 300));
    const copied = store.db.prepare('SELECT old_json, new_json FROM settlement_source_change WHERE workspace_id = ?').all(restored.workspaceId);
    assert.ok(copied.length >= 2);
    for (const r of copied) assert.equal(/stl-[0-9a-f]/.test(`${r.old_json}${r.new_json}`), false, 'no TILL locator in the restored history');
    assert.ok(copied.some((r) => r.new_json.includes('op://Privat/Kurswerk/token')), 'a foreign reference stays');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[INVARIANT M18b claim-race] the claim itself refuses a link another process closed after the first check', () => {
  // Guards pasteSession.ts redeemPasteSession's claim (`attempts < ?`, `expires_at > ?`): the second clock read
  // happens inside the write, so a clock that closes the link there plays another process meanwhile.
  for (const close of ['attempts', 'expiry']) {
    const t = refWorld();
    const minted = refused(save(t.agent), 'needs_secret');
    const token = minted.pasteAt.path.split('/').at(-1);
    let calls = 0;
    const clock = {
      now() {
        calls += 1;
        if (calls === 2 && close === 'attempts') t.store.db.prepare('UPDATE secret_paste_session SET attempts = 5 WHERE workspace_id = ?').run(t.workspaceId);
        return calls >= 2 && close === 'expiry' ? new Date(Date.parse(NOW) + 11 * 60_000).toISOString() : NOW;
      },
    };
    const ctx = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'paste_page', clock, ids: t.ids, settlementFeed: t.feed.port });
    refused(redeemSettlementPaste(ctx, token, { secret: PASTED, nonce: pasteFormNonce(token) }), 'paste_link_used', close);
    assert.equal(t.feed.tokens.size, 0, `${close}: nothing stored`);
  }
});

// ================================================================================================
// 7. Critic round 2 (PASS at ec6c265e4): its three LOW gaps
// ================================================================================================

test('[INVARIANT R2-1 early-delete-shared] clearing a literal token never deletes its item while another source names it', () => {
  // Guards source.ts saveSource's EARLY delete (`!namedElsewhere(ctx, heldLocator, before.id)`).
  const t = refWorld();
  must(save(t.owner, { feedToken: LITERAL }));
  const locator = row(t).token_ref;
  assert.match(locator, /^stl-[0-9a-f]+$/);
  // The owner names S1's own item on S2 (it is these books' item: no further setting needed).
  must(setSettlementSource(t.owner, { system: SYSTEM, processor: 'Zweitfix', baseUrl: BASE, fromDate: '2026-07-01', feedTokenRef: `keychain:till-settlement-feed/${locator}`, idempotencyKey: 'r21-b' }));
  // A bookkeeper clears S1: S2's item stays.
  must(save(t.keeper, { clearToken: true }));
  assert.equal(t.feed.tokens.get(locator), LITERAL, 'the item S2 names is still there');
  // A replacement by another reference keeps it too.
  must(save(t.owner, { feedToken: VAULT_TOKEN }));
  const second = row(t).token_ref;
  must(setSettlementSource(t.owner, { system: SYSTEM, processor: 'Drittfix', baseUrl: BASE, fromDate: '2026-07-01', feedTokenRef: `keychain:till-settlement-feed/${second}`, idempotencyKey: 'r21-c' }));
  must(save(t.owner, { feedTokenRef: 'op://Privat/Kurswerk/token' }));
  assert.equal(t.feed.tokens.get(second), VAULT_TOKEN);
});

/** A source that names an item under TILL's service these books never stored (the owner saved it, setting on). */
function unownedTillSource(t, ref = 'keychain:till-settlement-feed/stl-00aa11bb22cc33dd') {
  on(t.owner, 'secrets.allow_keychain_other');
  t.sources.ports.keychain.read = () => VAULT_TOKEN;
  must(save(t.owner, { feedTokenRef: ref }));
  setTemplate(t, t.owner);
  must(settingsSet(t.owner, { key: 'secrets.allow_keychain_other', value: 'off', reason: 'Testfall', idempotencyKey: `off-${Math.random()}` }));
}

test('[INVARIANT R2-2a pull-gate] an unowned TILL item refuses at the pull check when its setting is off, without reading', () => {
  // Guards source.ts preparePull's refuseUnownedTillItem (prevalidatePullSettlement runs preparePull only).
  const t = refWorld();
  unownedTillSource(t);
  const before = t.sources.reads.length;
  const r = refused(prevalidatePullSettlement(t.owner, { system: SYSTEM, processor: PROCESSOR, idempotencyKey: 'r22a' }), 'secret_ref_disabled');
  assert.equal(r.setting, 'secrets.allow_keychain_other');
  refused(pull(t.owner), 'secret_ref_disabled');
  assert.equal(t.feed.calls.length, 0, 'nothing fetched');
  assert.equal(t.sources.reads.length, before, 'nothing read');
});

test('[INVARIANT R2-2b read-gate] the same gate stands right before the read', () => {
  // Guards source.ts fetchFeedDocument's refuseUnownedTillItem (reached by the review and the pull alike).
  const t = refWorld();
  unownedTillSource(t);
  const source = t.store.db
    .prepare('SELECT id, source_system, source_processor, base_url, from_date, token_ref, token_address, feed_path, updated_by, updated_at FROM settlement_source WHERE workspace_id = ?')
    .get(t.workspaceId);
  const before = t.sources.reads.length;
  refused(fetchFeedDocument(t.owner, source, '2026-08-01', '2026-08-31'), 'secret_ref_disabled');
  assert.equal(t.sources.reads.length, before, 'nothing read');
  assert.equal(t.feed.calls.length, 0);
  // With the setting on, the same source pulls (so the refusal above is the gate, not a broken source).
  on(t.owner, 'secrets.allow_keychain_other');
  assert.equal(fetchFeedDocument(t.owner, source, '2026-08-01', '2026-08-31').read !== undefined, true);
});

test('[INVARIANT R2-3 any-spelling] every account under TILL\'s service that these books did not store is gated, in any spelling', () => {
  // Guards source.ts isTillServiceRef / unownedTillItem (the service compared case-insensitively, any account).
  const t = refWorld();
  const owned = pasted(t);
  const variants = [
    `keychain:till-settlement-feed/${owned.locator.toUpperCase()}`,
    'keychain:till-settlement-feed/kurswerk',
    'keychain:till-settlement-feed/STL-00AA11BB22CC33DD',
    `keychain:Till-Settlement-Feed/${owned.locator}`,
  ];
  for (const ref of variants) refused(save(t.owner, { feedTokenRef: ref }), 'secret_ref_disabled', ref);
  // On: still the owner's alone, and hidden from a bookkeeper's view.
  on(t.owner, 'secrets.allow_keychain_other');
  for (const ref of variants) refused(save(t.keeper, { feedTokenRef: ref }), 'secret_ref_owner_only', ref);
  must(save(t.owner, { feedTokenRef: 'keychain:till-settlement-feed/kurswerk' }));
  assert.equal(must(getSettlementSource(t.keeper, {})).sources[0].tokenRef, null, 'hidden from a non-owner');
  // Another spelling of the service is the same service: hidden from a non-owner too.
  must(save(t.owner, { feedTokenRef: 'keychain:Till-Settlement-Feed/kurswerk' }));
  assert.equal(must(getSettlementSource(t.keeper, {})).sources[0].tokenRef, null, 'any spelling of the service is hidden');
  assert.equal(must(getSettlementSource(t.owner, {})).sources[0].tokenRef, 'keychain:Till-Settlement-Feed/kurswerk');
  // The canonical spelling of an item these books stored needs no further setting.
  must(settingsSet(t.owner, { key: 'secrets.allow_keychain_other', value: 'off', reason: 'Testfall', idempotencyKey: 'r23-off' }));
  must(save(t.owner, { feedTokenRef: owned.ref }));
});

// ================================================================================================
// 8. Critic round 3 (PASS at ce8780e91): R3-P28, the orphaned literal item
// ================================================================================================

test('[INVARIANT R3-P28 minted-here] a literal item stays these books\' own after its source is cleared: it still pulls, and the last name deletes it', () => {
  // Guards source.ts mintedHere (the literal save in settlement_source_change) as read by BOTH tillItemOwnedHere
  // (the gate) and deletableItemOf (the last-name delete).
  const t = refWorld({}, LITERAL);
  must(save(t.owner, { feedToken: LITERAL }));
  const locator = row(t).token_ref;
  const s2 = { system: SYSTEM, processor: 'Zweitfix', baseUrl: BASE, fromDate: '2026-07-01' };
  must(setSettlementSource(t.owner, { ...s2, feedTokenRef: `keychain:till-settlement-feed/${locator}`, idempotencyKey: 'p28-b' }));
  // S1 is cleared: the item stays (S2 names it), and it is STILL these books' own.
  must(save(t.keeper, { clearToken: true }));
  assert.equal(t.feed.tokens.get(locator), LITERAL);
  // The gate half: S2 pulls with the setting for other entries off (its default), reading the item.
  must(setSettlementTemplate(t.owner, { system: SYSTEM, processor: 'Zweitfix', clearingAccountId: t.acc('1095'), kinds: templateKinds(t), idempotencyKey: 'p28-tpl' }));
  const doc = { ...feedDoc(), source: { system: SYSTEM, processor: 'Zweitfix', entity: 'Muster Grafik GmbH' } };
  t.feed.port.fetchFeed = (req) => (t.feed.calls.push(req), req.token === LITERAL ? { kind: 'response', status: 200, body: JSON.stringify(doc) } : { kind: 'response', status: 401, body: '{}' });
  must(pullSettlement(t.owner, { system: SYSTEM, processor: 'Zweitfix', from: '2026-08-01', to: '2026-08-31', idempotencyKey: 'p28-pull' }));
  assert.equal(t.feed.calls.at(-1).token, LITERAL);
  // A bookkeeper may re-save S2 as it is (the gate does not call it another book's item).
  must(setSettlementSource(t.keeper, { ...s2, feedTokenRef: `keychain:till-settlement-feed/${locator}`, fromDate: '2026-07-02', idempotencyKey: 'p28-keep' }));
  // The delete half: clearing S2, the last name, deletes the item.
  must(setSettlementSource(t.owner, { ...s2, clearToken: true, idempotencyKey: 'p28-c' }));
  assert.equal(t.feed.tokens.has(locator), false, 'no orphan left in the Keychain');
});
