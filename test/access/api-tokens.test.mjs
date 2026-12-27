// D264: personal API tokens. A person mints a token in one workspace; the token is its own governed
// seat (`token:<id>`) holding that person's LIVE rights there and nothing anywhere else; the secret is
// shown once and stored hashed; a revoked or expired token stops at the door on its next request.
//
// The identities are resolved exactly as the served door resolves them (`resolveServedRequest`), and
// the last case runs the real router over a real listener.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { getAction } from '../../dist/api/registry.js';
import { createLocalHttpRouter } from '../../dist/api/local-http.js';
import { resolveServedActor, resolveServedRequest, servedRateKey } from '../../dist/api/session.js';
import { extractApiToken } from '../../dist/api/served-mode.js';
import { capabilityFor, isGovernedSeat, memberFor } from '../../dist/core/access/capability.js';
import { isSettingsAgentSeat } from '../../dist/core/settings/settings.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

// Verwaltung unit 2: the local agent seat is governed and never writes access on a provisioned book (person_only); the
// local owner here is the studio seat, the file holder in person.
const localOwnerDeps = () => ({ ...freshDeps(), actor: 'studio' });
import { fixtureDb } from '../support/access-fixture.mjs';

const SERVED = { enabled: true, headerName: 'till-authenticated-subject' };
const call = (deps, name, input) => getAction(name).run(deps, input);
// A token's times are the WALL clock (D264, `credentialNow`), whatever date the book's clock says, so
// the door is probed at times relative to the real now.
const at = (days) => new Date(Date.now() + days * 86_400_000).toISOString();

function served(deps, subject) {
  const id = resolveServedActor(deps.store, subject);
  return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
}

/** A workspace with alice@ (bookkeeper) seated through the served door. */
function world(role = 'bookkeeper') {
  const deps = localOwnerDeps();
  const { workspaceId } = mintWorkspace(deps);
  const inv = call(deps, 'invite_member', { workspaceId, email: 'alice@muster.ch', role, idempotencyKey: 'inv-a' });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  const acc = call(served(deps, 'alice@muster.ch'), 'accept_invite', { token: inv.token });
  assert.equal(acc.ok, true, JSON.stringify(acc));
  return { deps, workspaceId, alice: served(deps, 'alice@muster.ch') };
}

function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

function asToken(deps, token, now = at(1)) {
  const id = resolveServedRequest(deps.store, bearer(token), SERVED, now);
  assert.equal(id.refused, undefined, `door refused: ${JSON.stringify(id)}`);
  return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
}

test('mint: the secret is shown once, stored as a hash only, and a replay never hands it out again', () => {
  const { deps, workspaceId, alice } = world();
  const minted = call(alice, 'mint_api_token', { workspaceId, label: 'Claude Desktop', expiresInDays: 30, idempotencyKey: 'm1' });
  assert.equal(minted.ok, true, JSON.stringify(minted));
  assert.match(minted.token, /^tillpat_[a-z2-7]{20}_[A-Za-z0-9_-]{43}$/);
  assert.equal(minted.actor, `token:${minted.id}`);
  const secret = minted.token.split('_').slice(2).join('_');

  // Nowhere in the book: not the token, not the secret.
  const dump = deps.store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((t) => JSON.stringify(deps.store.db.prepare(`SELECT * FROM "${t.name}"`).all()))
    .join('\n');
  assert.equal(dump.includes(secret), false, 'the secret reached a table');

  const replay = call(alice, 'mint_api_token', { workspaceId, label: 'Claude Desktop', expiresInDays: 30, idempotencyKey: 'm1' });
  assert.equal(replay.ok, true);
  assert.equal(replay.token, null);
  assert.equal(replay.replayed, true);
  assert.equal(replay.id, minted.id);
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM api_token').get().n, 1);

  const audit = deps.store.db
    .prepare("SELECT action, actor FROM audit_log WHERE workspace_id = ? AND entity_kind = 'api_token'")
    .all(workspaceId);
  assert.deepEqual(audit, [{ action: 'mint', actor: alice.actor }]);
});

test('the token is its own governed seat with the minter\'s rights, read live, in its own workspace only', () => {
  const { deps, workspaceId, alice } = world('bookkeeper');
  const minted = call(alice, 'mint_api_token', { workspaceId, label: 'Agent', idempotencyKey: 'm1' });
  const t = asToken(deps, minted.token);
  assert.equal(t.actor, `token:${minted.id}`);
  assert.equal(t.identitySource, 'served_subject');
  assert.equal(isGovernedSeat(deps.store, t.actor), true, 'a token must be the governed seat');
  assert.equal(capabilityFor(deps.store, workspaceId, t.actor, 'post', 'served_subject'), true);
  const me = call(t, 'whoami', { workspaceId });
  assert.equal(me.role, 'bookkeeper');

  // Demote alice: the token is demoted with her on its next call.
  const aliceMember = memberFor(deps.store, workspaceId, alice.actor);
  assert.equal(call(deps, 'set_role', { workspaceId, memberId: aliceMember.memberId, role: 'viewer' }).ok, true);
  assert.equal(capabilityFor(deps.store, workspaceId, t.actor, 'post', 'served_subject'), false);

  // Another workspace where alice is an owner: the token holds nothing there (§H-TENANT).
  const other = mintWorkspace(deps, 'Zweite AG', 'ws-2').workspaceId;
  const inv = call(deps, 'invite_member', { workspaceId: other, email: 'alice@muster.ch', role: 'owner', idempotencyKey: 'inv-b' });
  assert.equal(call(alice, 'accept_invite', { token: inv.token }).ok, true);
  assert.equal(capabilityFor(deps.store, other, alice.actor, 'post', 'served_subject'), true);
  assert.equal(memberFor(deps.store, other, t.actor), undefined);
  assert.equal(capabilityFor(deps.store, other, t.actor, 'read_books', 'served_subject'), false);

  // Revoke alice from the first workspace: the token resolves to nothing there, and it is revoked, so
  // re-inviting her later does not bring the old token back to life.
  assert.equal(call(deps, 'revoke_member', { workspaceId, memberId: aliceMember.memberId }).ok, true);
  assert.equal(memberFor(deps.store, workspaceId, t.actor), undefined);
  const back = call(deps, 'invite_member', { workspaceId, email: 'alice@muster.ch', role: 'owner', idempotencyKey: 'inv-c' });
  assert.equal(call(alice, 'accept_invite', { token: back.token }).ok, true);
  assert.equal(memberFor(deps.store, workspaceId, t.actor), undefined, 'a revoked member\'s token came back with the re-invite');
  assert.equal(resolveServedRequest(deps.store, bearer(minted.token), SERVED, at(1)).reason, 'revoked');
});

test('only a person mints: a token, the agent seat and a stranger are refused', () => {
  const { deps, workspaceId, alice } = world();
  const minted = call(alice, 'mint_api_token', { workspaceId, label: 'Agent', idempotencyKey: 'm1' });
  const t = asToken(deps, minted.token);
  const byToken = call(t, 'mint_api_token', { workspaceId, label: 'Zweites', idempotencyKey: 'm2' });
  // Refused either by the engine (person_only) or held by the approval dial before it: never minted.
  assert.notEqual(byToken.ok === true && typeof byToken.token === 'string', true, JSON.stringify(byToken));
  const byAgent = call({ ...deps, actor: 'agent' }, 'mint_api_token', { workspaceId, label: 'x', idempotencyKey: 'm3' });
  assert.notEqual(byAgent.ok === true && typeof byAgent.token === 'string', true, JSON.stringify(byAgent));
  const stranger = served(deps, 'nobody@muster.ch');
  const byStranger = call(stranger, 'mint_api_token', { workspaceId, label: 'x', idempotencyKey: 'm4' });
  assert.equal(byStranger.ok, false);
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS n FROM api_token').get().n, 1);
});

test('revoke: the door refuses the token on its next request; only the minter sees and revokes it', () => {
  const { deps, workspaceId, alice } = world();
  const minted = call(alice, 'mint_api_token', { workspaceId, label: 'Skript', idempotencyKey: 'm1' });
  // bob, another member without manage_members, sees none of alice's tokens and cannot revoke hers.
  const inv = call(deps, 'invite_member', { workspaceId, email: 'bob@muster.ch', role: 'bookkeeper', idempotencyKey: 'inv-b' });
  const bob = served(deps, 'bob@muster.ch');
  assert.equal(call(bob, 'accept_invite', { token: inv.token }).ok, true);
  const bobsList = call(served(deps, 'bob@muster.ch'), 'list_api_tokens', { workspaceId });
  assert.deepEqual(bobsList.tokens, []);
  const bobRevoke = call(served(deps, 'bob@muster.ch'), 'revoke_api_token', { workspaceId, tokenId: minted.id });
  assert.equal(bobRevoke.ok, false);
  assert.equal(bobRevoke.error, 'not_found');
  assert.equal(call(served(deps, 'bob@muster.ch'), 'list_api_tokens', { workspaceId, all: true }).ok, false, 'all:true needs manage_members');

  const list = call(alice, 'list_api_tokens', { workspaceId });
  assert.equal(list.tokens.length, 1);
  assert.equal(list.tokens[0].state, 'active');
  assert.equal(JSON.stringify(list).includes('secret'), false);
  assert.equal(JSON.stringify(list).includes('tillpat_'), false);

  const revoked = call(alice, 'revoke_api_token', { workspaceId, tokenId: minted.id });
  assert.equal(revoked.ok, true);
  const again = call(alice, 'revoke_api_token', { workspaceId, tokenId: minted.id });
  assert.equal(again.ok, true);
  assert.equal(again.revokedAt, revoked.revokedAt);
  const door = resolveServedRequest(deps.store, bearer(minted.token), SERVED, at(1));
  assert.equal(door.error, 'invalid_token');
  assert.equal(door.reason, 'revoked');
  assert.equal(call(alice, 'list_api_tokens', { workspaceId }).tokens[0].state, 'revoked');
});

test('expiry: the setting caps the lifetime, and the door refuses an expired token', () => {
  const { deps, workspaceId, alice } = world('owner');
  const tooLong = call(alice, 'mint_api_token', { workspaceId, label: 'x', expiresInDays: 366, idempotencyKey: 'm0' });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.error, 'invalid_input');
  const set = call(alice, 'settings_set', { workspaceId, key: 'access.api_token_max_days', value: 30, idempotencyKey: 's1' });
  assert.equal(set.ok, true, JSON.stringify(set));
  assert.equal(call(alice, 'mint_api_token', { workspaceId, label: 'x', expiresInDays: 31, idempotencyKey: 'm1' }).ok, false);
  const minted = call(alice, 'mint_api_token', { workspaceId, label: 'x', idempotencyKey: 'm2' });
  assert.equal(minted.ok, true);
  // No lifetime named: 90 clipped to the cap of 30.
  assert.equal(new Date(minted.expiresAt).getTime() - new Date(minted.createdAt).getTime(), 30 * 86_400_000);
  assert.equal(resolveServedRequest(deps.store, bearer(minted.token), SERVED, at(29)).refused, undefined);
  const late = resolveServedRequest(deps.store, bearer(minted.token), SERVED, at(31));
  assert.equal(late.error, 'invalid_token');
  assert.equal(late.reason, 'expired');
});

test('the door: a wrong secret, a token beside a subject, and a local install', () => {
  const { deps, workspaceId, alice } = world();
  const minted = call(alice, 'mint_api_token', { workspaceId, label: 'x', idempotencyKey: 'm1' });
  const forged = minted.token.slice(0, -4) + (minted.token.endsWith('AAAA') ? 'BBBB' : 'AAAA');
  const wrong = resolveServedRequest(deps.store, bearer(forged), SERVED, at(1));
  assert.equal(wrong.error, 'invalid_token');
  assert.equal(wrong.reason, 'unknown');
  const both = resolveServedRequest(
    deps.store,
    { ...bearer(minted.token), 'till-authenticated-subject': 'alice@muster.ch' },
    SERVED,
    at(1),
  );
  assert.equal(both.error, 'ambiguous_identity');
  // Local mode never reads the header.
  assert.equal(extractApiToken(bearer(minted.token), { enabled: false, headerName: 'till-authenticated-subject' }), null);
  // Any other bearer is not a token and falls through to the subject.
  assert.equal(resolveServedRequest(deps.store, { authorization: 'Bearer abc', 'till-authenticated-subject': 'alice@muster.ch' }, SERVED).actor, alice.actor);
  // The rate limit charges a token only once it verifies; a forged secret charges nothing (the IP
  // bucket binds it), so a known id cannot drain the real agent's bucket.
  assert.equal(servedRateKey(deps.store, bearer(minted.token), SERVED, at(1)), `token:${minted.id}`);
  assert.equal(servedRateKey(deps.store, bearer(forged), SERVED, at(1)), null);
});

test('over the real router: a REST call with the token runs as the token seat', async () => {
  const { deps, workspaceId, alice } = world();
  const minted = call(alice, 'mint_api_token', { workspaceId, label: 'x', expiresInDays: 365, idempotencyKey: 'm1' });
  assert.equal(minted.ok, true, JSON.stringify(minted));
  const router = createLocalHttpRouter(deps, { rest: true, servedMode: SERVED });
  const http = createServer((req, res) => void router.handle(req, res));
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (http.address());
  try {
    // The book's clock is 2026-07-16 and the door reads the wall clock: a 365-day token is live today.
    const res = await fetch(`http://127.0.0.1:${port}/api/whoami`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(minted.token) },
      body: JSON.stringify({ workspaceId }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.actor, `token:${minted.id}`);
    assert.equal(body.role, 'bookkeeper');
    const forged = await fetch(`http://127.0.0.1:${port}/api/whoami`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tillpat_aaaaaaaaaaaaaaaaaaaa_' + 'A'.repeat(43) },
      body: JSON.stringify({ workspaceId }),
    });
    assert.equal(forged.status, 401);
    assert.equal((await forged.json()).error, 'invalid_token');
  } finally {
    await router.closeAll();
    await new Promise((resolve) => http.close(resolve));
    deps.store.close();
  }
});

test('expiry reaches past the door: a lapsed token holds nothing, even for work it authored earlier', () => {
  const { deps, workspaceId, alice } = world();
  const minted = call(alice, 'mint_api_token', { workspaceId, label: 'Regel', idempotencyKey: 'm1' });
  const actor = `token:${minted.id}`;
  assert.equal(capabilityFor(deps.store, workspaceId, actor, 'post', 'served_subject'), true);
  // A rule or a scheduled job runs as its author without passing the door: lapse the token in place.
  fixtureDb(deps.store).prepare('UPDATE api_token SET expires_at = ? WHERE id = ?').run(at(-1), minted.id);
  assert.equal(memberFor(deps.store, workspaceId, actor), undefined);
  assert.equal(capabilityFor(deps.store, workspaceId, actor, 'post', 'served_subject'), false);
});

test('settings: tokens can be switched off, and the default lifetime is a setting', () => {
  const { deps, workspaceId } = world('owner');
  const owner = served(deps, 'alice@muster.ch');
  assert.equal(call(owner, 'settings_set', { workspaceId, key: 'access.api_token_default_days', value: 7, idempotencyKey: 's1' }).ok, true);
  const minted = call(owner, 'mint_api_token', { workspaceId, label: 'x', idempotencyKey: 'm1' });
  assert.equal(new Date(minted.expiresAt).getTime() - new Date(minted.createdAt).getTime(), 7 * 86_400_000);
  const listed = call(owner, 'list_api_tokens', { workspaceId });
  assert.equal(listed.defaultDays, 7);
  assert.equal(listed.enabled, true);

  assert.equal(call(owner, 'settings_set', { workspaceId, key: 'access.api_tokens', value: false, idempotencyKey: 's2' }).ok, true);
  const off = call(owner, 'mint_api_token', { workspaceId, label: 'y', idempotencyKey: 'm2' });
  assert.equal(off.ok, false);
  assert.equal(off.error, 'tokens_off');
  assert.equal(call(owner, 'list_api_tokens', { workspaceId }).enabled, false);
});

test('an owner sees every member\'s tokens and can revoke any of them', () => {
  const { deps, workspaceId, alice } = world('bookkeeper');
  const minted = call(alice, 'mint_api_token', { workspaceId, label: 'Skript', idempotencyKey: 'm1' });
  const inv = call(deps, 'invite_member', { workspaceId, email: 'olga@muster.ch', role: 'owner', idempotencyKey: 'inv-o' });
  assert.equal(call(served(deps, 'olga@muster.ch'), 'accept_invite', { token: inv.token }).ok, true);
  const olga = served(deps, 'olga@muster.ch');
  assert.deepEqual(call(olga, 'list_api_tokens', { workspaceId }).tokens, [], 'without all, only her own');
  const all = call(olga, 'list_api_tokens', { workspaceId, all: true });
  assert.equal(all.ok, true, JSON.stringify(all));
  assert.equal(all.tokens.length, 1);
  assert.equal(all.tokens[0].id, minted.id);
  assert.equal(typeof all.tokens[0].userId, 'string');
  const revoked = call(olga, 'revoke_api_token', { workspaceId, tokenId: minted.id });
  assert.equal(revoked.ok, true, JSON.stringify(revoked));
  assert.equal(resolveServedRequest(deps.store, bearer(minted.token), SERVED, at(1)).reason, 'revoked');
});

test('a token never decides who sits in the workspace, and counts as an agent seat for settings', () => {
  const { deps, workspaceId } = world('owner');
  const owner = served(deps, 'alice@muster.ch');
  const minted = call(owner, 'mint_api_token', { workspaceId, label: 'Agent', idempotencyKey: 'm1' });
  const t = asToken(deps, minted.token);
  const seats = () => deps.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_member WHERE workspace_id = ?').get(workspaceId).n;
  const before = seats();
  const inv = call(t, 'invite_member', { workspaceId, email: 'eve@muster.ch', role: 'owner', idempotencyKey: 'inv-e' });
  assert.notEqual(inv.ok, true, JSON.stringify(inv));
  const roleDef = call(t, 'define_role', { workspaceId, name: 'Neu', capabilities: ['read_books'], idempotencyKey: 'r1' });
  assert.notEqual(roleDef.ok, true, JSON.stringify(roleDef));
  assert.equal(seats(), before, 'a token seated someone');
  assert.equal(isSettingsAgentSeat({ store: deps.store }, t.actor), true);
});
