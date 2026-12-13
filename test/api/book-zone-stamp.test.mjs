/**
 * The book's zone seam (engine-book-day, the Studio's zone re-cut, `docs/planning/book-day-studio-zone-recut.md`):
 * every answer, ok or refusal, of a call that names a workspace states that book's `time.zone` to a caller seated on it,
 * MCP in `_meta`
 * (`tillbooks/bookZone`), the REST twin in `RestResponse.bookZone` and on the wire in the `x-till-book-zone` header.
 * The stamp is computed AFTER the verb ran and never stored, so `settings_set time.zone` answers with the new zone and
 * an idempotent replay with the CURRENT one. The seat decides, not the verb's gate: a member refused a read, an ungated,
 * a plugin or an unknown verb is still told; a stranger, a missing book or no book at all gets nothing. The verb's
 * Result text is byte-identical whatever the zone: only the envelope gains a key.
 *
 * SYNTHETIC BY CONSTRUCTION: invented names, in-memory stores, no real book.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { callTool, callToolAsync, makeApiDeps, BOOK_ZONE_META_KEY } from '../../dist/api/mcp.js';
import { handleRest, handleRestAsync, BOOK_ZONE_HEADER } from '../../dist/api/rest.js';
import { createLocalHttpRouter } from '../../dist/api/local-http.js';
import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from './support.mjs';
import { mintStudioKey, studioHeaders } from './studio-key-support.mjs';

/** A person's book: the studio seat mints it and is its owner, so no dial drafts a write. */
function book() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps, 'Zonen Beispiel GmbH', 'zone-ws');
  return { deps, workspaceId };
}

const metaZone = (res) => res._meta?.[BOOK_ZONE_META_KEY];
const parsed = (res) => JSON.parse(res.content[0].text);

test('an ok workspace call carries the book zone on both doors, the default first', async () => {
  const { deps, workspaceId } = book();
  const input = { workspaceId, key: 'time.zone' };
  const mcp = callTool(deps, 'settings_get', input);
  assert.equal(parsed(mcp).ok, true);
  assert.equal(metaZone(mcp), 'Europe/Zurich');
  assert.equal(metaZone(await callToolAsync(deps, 'settings_get', input)), 'Europe/Zurich', 'the awaiting door too');
  const rest = handleRest('settings_get', input, deps);
  assert.equal(rest.bookZone, 'Europe/Zurich');
  assert.equal((await handleRestAsync('settings_get', input, deps)).bookZone, 'Europe/Zurich');
  assert.equal('bookZone' in rest.body, false, 'the stamp is beside the body, never in it');
  assert.deepEqual(parsed(mcp), rest.body, 'the two doors still answer the same Result');
  deps.store.close();
});

test('settings_set time.zone answers with the NEW zone: the stamp is read after the verb', () => {
  const { deps, workspaceId } = book();
  const set = callTool(deps, 'settings_set', { workspaceId, key: 'time.zone', value: 'UTC', idempotencyKey: 'tz-utc' });
  assert.equal(parsed(set).ok, true, set.content[0].text);
  assert.equal(metaZone(set), 'UTC');
  assert.equal(handleRest('settings_get', { workspaceId, key: 'time.zone' }, deps).bookZone, 'UTC');
  deps.store.close();
});

test('a refusal carries the stamp too, on either door: the seat decides, not the verb', () => {
  const { deps, workspaceId } = book();
  const bad = { workspaceId, key: 'time.zone', value: 'Mars/Olympus', idempotencyKey: 'tz-bad' };
  const mcp = callTool(deps, 'settings_set', bad);
  assert.equal(parsed(mcp).ok, false);
  assert.equal(mcp.isError, true);
  assert.equal(metaZone(mcp), 'Europe/Zurich');
  const rest = handleRest('settings_set', { ...bad, idempotencyKey: 'tz-bad-2' }, deps);
  assert.equal(rest.body.ok, false);
  assert.equal(rest.bookZone, 'Europe/Zurich');
  deps.store.close();
});

/**
 * A provisioned book (the D50 flip seats the local owner), a custom role holding exactly `post` and `read_books`
 * (no `read_master_data`, so `settings_get` is refused), one accepted member on it, and a stranger.
 */
function seatedBook() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps, 'Mitglieder Beispiel GmbH', 'members-ws');
  const run = (verb, input, who = deps) => /** @type {any} */ (getAction(verb)).run(who, input);
  const flip = run('invite_member', { workspaceId, email: 'flip@example.invalid', role: 'viewer', idempotencyKey: 'inv-flip' });
  assert.equal(flip.ok, true, JSON.stringify(flip));
  const role = run('define_role', { workspaceId, name: 'Nur buchen', capabilities: ['post', 'read_books'], idempotencyKey: 'role-1' });
  assert.equal(role.ok, true, JSON.stringify(role));
  const invite = run('invite_member', { workspaceId, email: 'clerk@example.invalid', role: role.roleId, idempotencyKey: 'inv-clerk' });
  assert.equal(invite.ok, true, JSON.stringify(invite));
  const seat = (subject) => {
    const id = resolveServedActor(deps.store, subject);
    return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  };
  assert.equal(run('accept_invite', { token: invite.token }, seat('clerk@example.invalid')).ok, true);
  return { deps, workspaceId, member: seat('clerk@example.invalid'), stranger: seat('stranger@example.invalid') };
}

test('a member whose role cannot read settings is refused settings_get and still told the zone', () => {
  const { deps, workspaceId, member } = seatedBook();
  const input = { workspaceId, key: 'time.zone' };
  const mcp = callTool(member, 'settings_get', input);
  assert.equal(parsed(mcp).ok, false, 'the verb refuses: the role lacks read_master_data');
  assert.equal(parsed(mcp).error, 'permission_denied');
  assert.equal(metaZone(mcp), 'Europe/Zurich', 'the seat is told the zone all the same');
  const rest = handleRest('settings_get', input, member);
  assert.equal(rest.body.ok, false);
  assert.equal(rest.bookZone, 'Europe/Zurich');
  deps.store.close();
});

test('an ungated, a plugin and an undeclared verb called by a member carry the stamp', async () => {
  const { deps, workspaceId, member } = seatedBook();
  for (const verb of ['whoami', 'list_plugins', 'no_such_tool']) {
    assert.equal(metaZone(callTool(member, verb, { workspaceId })), 'Europe/Zurich', `${verb} over MCP`);
    assert.equal(metaZone(await callToolAsync(member, verb, { workspaceId })), 'Europe/Zurich', `${verb} over awaiting MCP`);
    assert.equal(handleRest(verb, { workspaceId }, member).bookZone, 'Europe/Zurich', `${verb} over REST`);
    assert.equal((await handleRestAsync(verb, { workspaceId }, member)).bookZone, 'Europe/Zurich', `${verb} over awaiting REST`);
  }
  assert.equal(handleRest('no_such_tool', { workspaceId }, member).status, 404, 'still the unknown-action answer');
  deps.store.close();
});

test('a stranger gets no stamp, on an ok answer and on a refusal; no workspace, no stamp', () => {
  const { deps, workspaceId, member, stranger } = seatedBook();
  // An ungated verb answers the stranger ok, and says nothing about the book.
  const ok = callTool(stranger, 'whoami', { workspaceId });
  assert.equal(parsed(ok).ok, true, ok.content[0].text);
  assert.equal(ok._meta, undefined);
  assert.equal('bookZone' in handleRest('whoami', { workspaceId }, stranger), false);
  // A gated read the stranger is refused: nothing either.
  const denied = callTool(stranger, 'settings_get', { workspaceId, key: 'time.zone' });
  assert.equal(parsed(denied).ok, false);
  assert.equal(denied._meta, undefined);
  assert.equal('bookZone' in handleRest('settings_get', { workspaceId, key: 'time.zone' }, stranger), false);
  assert.equal(callTool(stranger, 'no_such_tool', { workspaceId })._meta, undefined);
  // A book that does not exist, and no book at all: nothing to state, even to a member.
  assert.equal(callTool(member, 'whoami', { workspaceId: 'ws_missing' })._meta, undefined);
  assert.equal(callTool(member, 'list_workspaces', {})._meta, undefined);
  deps.store.close();
});

test('an idempotent replay carries the CURRENT zone, and its Result is the stored one', () => {
  const { deps, workspaceId } = book();
  const contact = { workspaceId, partyRole: 'customer', name: 'Beispiel Kundin AG', idempotencyKey: 'contact-1' };
  const first = callTool(deps, 'create_contact', contact);
  assert.equal(parsed(first).ok, true, first.content[0].text);
  assert.equal(metaZone(first), 'Europe/Zurich');
  assert.equal(parsed(callTool(deps, 'settings_set', { workspaceId, key: 'time.zone', value: 'UTC', idempotencyKey: 'tz-2' })).ok, true);
  const replay = callTool(deps, 'create_contact', contact);
  assert.deepEqual(parsed(replay), parsed(first), 'the replay is the stored answer, whatever the zone now');
  assert.equal(metaZone(replay), 'UTC', 'the stamp is never stored: it is the zone now');
  const viaRest = handleRest('create_contact', contact, deps);
  assert.equal(JSON.stringify(viaRest.body), replay.content[0].text, 'the two doors replay the same text');
  assert.equal(viaRest.bookZone, 'UTC');
  deps.store.close();
});

test('the stamp never touches the Result: the same call on the same book, with and without it, Zurich and UTC', () => {
  const { deps, workspaceId, member, stranger } = seatedBook();
  const input = { workspaceId, key: 'time.zone' };
  // The same refused call by the same member on the same book state, once through the door that stamps the envelope
  // (MCP `_meta`) and once as the bare Result (the REST body, whose stamp sits beside it): the same text, and the text
  // names no zone. A stranger making the same call gets the same refusal, unstamped.
  const withStamp = callTool(member, 'settings_get', input);
  const bare = handleRest('settings_get', input, member);
  assert.equal(metaZone(withStamp), 'Europe/Zurich');
  assert.equal(bare.bookZone, 'Europe/Zurich');
  assert.equal(withStamp.content[0].text, JSON.stringify(bare.body), 'the text block is the verb Result, nothing added');
  assert.equal(withStamp.content[0].text.includes('Europe/Zurich'), false, 'the zone is not in the Result');
  const without = callTool(stranger, 'settings_get', input);
  assert.equal(without._meta, undefined);
  assert.equal(parsed(without).error, parsed(withStamp).error);
  // The same ok call, the same book, the same caller: once in Zurich, once after the book moved to UTC. The setting
  // read is not the zone, so the Result is identical byte for byte; only `_meta` follows the zone.
  const read = () => callTool(deps, 'settings_get', { workspaceId, key: 'audit.ask_reason' });
  const zurich = read();
  assert.equal(parsed(callTool(deps, 'settings_set', { workspaceId, key: 'time.zone', value: 'UTC', idempotencyKey: 'tz-3' })).ok, true);
  const utc = read();
  assert.equal(utc.content[0].text, zurich.content[0].text);
  assert.equal(handleRest('settings_get', { workspaceId, key: 'audit.ask_reason' }, deps).body.ok, true);
  assert.equal(JSON.stringify(handleRest('settings_get', { workspaceId, key: 'audit.ask_reason' }, deps).body), utc.content[0].text, 'REST body = MCP text');
  assert.deepEqual(Object.keys(utc).sort(), ['_meta', 'content']);
  assert.equal(metaZone(zurich), 'Europe/Zurich');
  assert.equal(metaZone(utc), 'UTC');
  deps.store.close();
});

test('the HTTP host writes the stamp as the x-till-book-zone header, on ok and on a refusal', async () => {
  const key = mintStudioKey();
  const { deps, store } = makeApiDeps();
  const router = createLocalHttpRouter(deps, { rest: true, studioKey: key });
  const http = createServer((req, res) => {
    void router.handle(req, res).then((handled) => {
      if (handled) return;
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    });
  });
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (http.address());
  const post = (action, input) =>
    fetch(`http://127.0.0.1:${port}/api/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...studioHeaders(key) },
      body: JSON.stringify(input),
    });
  try {
    const minted = await post('create_workspace', { name: 'Kopfzeile GmbH', idempotencyKey: 'hdr-ws' });
    const { workspaceId } = /** @type {any} */ (await minted.json());
    assert.equal(minted.headers.get(BOOK_ZONE_HEADER), null, 'no workspace named, no stamp');
    const got = await post('settings_get', { workspaceId, key: 'time.zone' });
    assert.equal(got.status, 200);
    assert.equal(got.headers.get(BOOK_ZONE_HEADER), 'Europe/Zurich');
    const body = /** @type {any} */ (await got.json());
    assert.equal(body.bookZone, undefined, 'the stamp is a header, never in the body');
    const refused = await post('settings_set', { workspaceId, key: 'time.zone', value: 'Mars/Olympus', idempotencyKey: 'hdr-bad' });
    assert.equal(refused.status, 422);
    assert.equal(refused.headers.get(BOOK_ZONE_HEADER), 'Europe/Zurich', 'a refusal carries the stamp too');
  } finally {
    await router.closeAll();
    await new Promise((resolve) => http.close(resolve));
    store.close();
  }
});
