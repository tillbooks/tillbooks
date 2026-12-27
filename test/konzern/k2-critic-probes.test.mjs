// A46 K2 non-author code critic probes (20.12.2026). Every company, account and amount is invented. Each probe
// asserts the SOUND behaviour, so `not ok` is a finding; see docs/planning/critics/konzern-k2-code-critic-2012.md.
import test from 'node:test';
import assert from 'node:assert/strict';

import { call } from './fixture.mjs';
import { icWorld, k2World, post, accountId, setDepth, STUDIO, entryCount, linePartner } from './k2-fixture.mjs';

test('probe 1: a posting with a partner stays reversible after its account is no longer a Konzernkonto', () => {
  const w = icWorld();
  const posted = post(w.deps, w.P, { debit: '1140', credit: '3400', amount: 480000, key: 'p1-post', partner: w.S });
  assert.equal(posted.ok, true, JSON.stringify(posted));
  // The company's own verb takes the flag off again; clearing needs no depth and checks no posted line.
  const unflag = call(STUDIO(w.deps), 'update_account', { workspaceId: w.P, accountId: accountId(w.deps, w.P, '1140'), icAccount: false });
  assert.equal(unflag.ok, true, JSON.stringify(unflag));
  const before = entryCount(w.deps, w.P);
  const reversed = call(STUDIO(w.deps), 'reverse_entry', { workspaceId: w.P, entryId: posted.entryId, idempotencyKey: 'p1-rev' });
  // Sound: a correction is a reversing entry, and a reversal is never refused (US-A46.86 Boundary).
  assert.equal(reversed.ok, true, JSON.stringify(reversed));
  assert.equal(entryCount(w.deps, w.P), before + 1);
  assert.equal(linePartner(w.deps, reversed.reversalId, '1140'), w.S);
});

test('probe 2: the same reversal after the group went back to off and the flag came off', () => {
  const w = icWorld();
  const posted = post(w.deps, w.P, { debit: '1140', credit: '3400', amount: 120000, key: 'p2-post', partner: w.H });
  assert.equal(posted.ok, true, JSON.stringify(posted));
  setDepth(w.deps, w.g, 'off', 'p2-off');
  const unflag = call(STUDIO(w.deps), 'update_account', { workspaceId: w.P, accountId: accountId(w.deps, w.P, '1140'), icAccount: false });
  assert.equal(unflag.ok, true, JSON.stringify(unflag));
  // At off the flag can no longer be set again (group_depth), so nothing in the Studio or MCP could unblock it.
  const reflag = call(STUDIO(w.deps), 'update_account', { workspaceId: w.P, accountId: accountId(w.deps, w.P, '1140'), icAccount: true });
  assert.equal(reflag.error, 'invalid_input', JSON.stringify(reflag));
  const reversed = call(STUDIO(w.deps), 'reverse_entry', { workspaceId: w.P, entryId: posted.entryId, idempotencyKey: 'p2-rev' });
  assert.equal(reversed.ok, true, JSON.stringify(reversed));
});

test('probe 3: ic_vat_map_set replays its stored answer after the depth was lowered (replay before the state check)', () => {
  const w = icWorld();
  const seed = call(STUDIO(w.deps), 'vat_seed_defaults', { workspaceId: w.P });
  assert.equal(seed.ok, true, JSON.stringify(seed));
  const args = { workspaceId: w.P, partnerCompanyId: w.S, senderCode: 'UST81', senderRateBp: 810, receiverCode: 'VST-M', idempotencyKey: 'p3-map' };
  const first = call(STUDIO(w.deps), 'ic_vat_map_set', args);
  assert.equal(first.ok, true, JSON.stringify(first));
  setDepth(w.deps, w.g, 'view', 'p3-view');
  const again = call(STUDIO(w.deps), 'ic_vat_map_set', args);
  assert.deepEqual(again, first);
});

test('probe 4: a one-person book outside any group answers post_entry and list_accounts as today', () => {
  const w = k2World({ n: 2, members: 2 });
  // A third company would be outside the group; the fixture's first company is in a group at off: no K2 key leaks.
  const posted = post(w.deps, w.P, { debit: '1020', credit: '3400', amount: 10000, key: 'p4-post' });
  assert.equal(posted.ok, true, JSON.stringify(posted));
  assert.equal('icWarnings' in posted, false);
  const accounts = call(STUDIO(w.deps), 'list_accounts', { workspaceId: w.P });
  assert.equal(accounts.ok, true);
  assert.equal(accounts.accounts.some((a) => 'icAccount' in a || 'icPartnerCompany' in a), false);
  const list = call(STUDIO(w.deps), 'ic_vat_map_list', { workspaceId: w.P });
  assert.equal('seat' in list, false, JSON.stringify(list));
});
