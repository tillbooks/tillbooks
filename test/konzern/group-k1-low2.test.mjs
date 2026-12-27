// @ts-nocheck
// A46 K1, critic r3 LOW 2 (19.12.2026): the holder of a share is a member on EVERY day of the new
// row, and a company never holds itself (only the parent's own membership row names the parent twice).
// Every company, person and amount is invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { memberThroughout } from '../../dist/core/group/structure.js';
import { call, groupFile, makeGroup } from './fixture.mjs';

const set = (deps, input, actor = 'studio') => call({ ...deps, actor }, 'group_member_set', input);

// --- LOW 2 ---------------------------------------------------------------------------------------------------
test('LOW 2: a holder must be a member on EVERY day of the row, not on one of them', () => {
  const { deps, companies } = groupFile(3);
  const [P, A, S] = companies;
  const g = makeGroup(deps, [P, A, S], 'kz-g');
  // Muster Handel AG is in the group until 31.12.2025, then again from 01.03.2026.
  assert.equal(set(deps, { groupId: g, companyWorkspaceId: A, validTo: '2025-12-31', idempotencyKey: 'a-end' }).ok, true);
  assert.equal(set(deps, { groupId: g, companyWorkspaceId: A, validFrom: '2026-03-01', idempotencyKey: 'a-back' }).ok, true);
  // Open-ended across the gap: in on the first day, out in January and February.
  const across = set(deps, { groupId: g, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 2000, validFrom: '2025-06-01', idempotencyKey: 's1' });
  assert.deepEqual(across, { ok: false, error: 'invalid_input', field: 'holderCompanyId' });
  // Ended inside the gap: the first day after its end is outside.
  assert.equal(set(deps, { groupId: g, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 2000, validFrom: '2025-06-01', validTo: '2026-01-01', idempotencyKey: 's2' }).error, 'invalid_input');
  // Starting inside the gap and running into the second stretch.
  assert.equal(set(deps, { groupId: g, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 2000, validFrom: '2026-02-28', idempotencyKey: 's3' }).error, 'invalid_input');
  // Each stretch alone is fine.
  assert.equal(set(deps, { groupId: g, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 2000, validFrom: '2025-06-01', validTo: '2025-12-31', idempotencyKey: 's4' }).ok, true);
  assert.equal(set(deps, { groupId: g, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 2000, validFrom: '2026-03-01', idempotencyKey: 's5' }).ok, true);
});

test('LOW 2: a company never holds itself; the parent keeps its own membership row', () => {
  const { deps, companies } = groupFile(2);
  const [P, S] = companies;
  const g = makeGroup(deps, [P, S], 'kz-g');
  const self = set(deps, { groupId: g, companyWorkspaceId: S, holderCompanyId: S, capitalShareBp: 1000, validFrom: '2025-01-01', idempotencyKey: 'self' });
  assert.deepEqual(self, { ok: false, error: 'invalid_input', field: 'holderCompanyId' });
  assert.equal(set(deps, { groupId: g, companyWorkspaceId: P, method: 'full', validFrom: '2025-01-01', idempotencyKey: 'p' }).ok, true, "the parent's own row");
});

test('memberThroughout: every day of [start, end], counting ends, gaps and the pair rule', () => {
  const row = (seq, holder, validFrom, validTo) => ({ seq, companyWorkspaceId: 'S', holderCompanyId: holder, validFrom, validTo, capitalShareBp: null, votingShareBp: null, method: 'full', taxRateBp: null, setBy: 'studio', at: '' });
  const h = [row(1, 'P', '2025-01-01', '2025-12-31'), row(2, 'A', '2026-01-01', null)];
  assert.equal(memberThroughout(h, 'S', '2025-01-01', '9999-12-31'), true, 'handover on the next day, no gap');
  const gap = [row(1, 'P', '2025-01-01', '2025-12-31'), row(2, 'A', '2026-01-02', null)];
  assert.equal(memberThroughout(gap, 'S', '2025-06-01', '2026-06-01'), false, 'one day out');
  assert.equal(memberThroughout(gap, 'S', '2026-01-02', '2026-06-01'), true);
  assert.equal(memberThroughout(gap, 'S', '2024-12-31', '2025-06-01'), false, 'the day before the first row');
  // The pair rule: a later row of the same holder that ends replaces the open one.
  const pair = [row(1, 'P', '2025-01-01', null), row(2, 'P', '2025-01-01', '2025-03-31')];
  assert.equal(memberThroughout(pair, 'S', '2025-01-01', '2025-03-31'), true);
  assert.equal(memberThroughout(pair, 'S', '2025-01-01', '2025-04-01'), false);
  assert.equal(memberThroughout(h, 'S', '2025-02-01', '2025-01-01'), false, 'an empty range is no membership');
});
